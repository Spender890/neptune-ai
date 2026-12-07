#!/usr/bin/env python3
"""
NEPTUNE-AI Vision & 3-Stage Smart Access Microservice
Flow: Close-Range Wake Gesture -> Voice Passphrase (Intercom Mic + Whisper) -> Hand-Sign Finger PIN -> Door Unlock.
Automatically saves event snapshots and reports wake/voice/unlock events to Neptune Backend (daytime speaker vs quiet night Cockpit alerts).
"""

import audioop
from collections import Counter, deque
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import math
import os
import re
import socket
import struct
import subprocess
import threading
import time
import urllib.parse
import urllib.request

os.environ.setdefault("OPENCV_FFMPEG_CAPTURE_OPTIONS", "rtsp_transport;tcp|fflags;nobuffer|flags;low_delay")

import cv2
import mediapipe as mp
import numpy as np
import requests
from requests.auth import HTTPDigestAuth

DATA_DIR = os.environ.get("DATA_DIR", "/app/data")
CONFIG_PATH = os.path.join(DATA_DIR, "vision_config.json")
EVENTS_DIR = os.path.join(DATA_DIR, "vision_events")
BACKEND_URL = os.environ.get("BACKEND_URL", "http://neptune-backend:3000").rstrip("/")
HA_URL = os.environ.get("HOMEASSISTANT_URL", "").rstrip("/")
HA_TOKEN = os.environ.get("HOMEASSISTANT_TOKEN", "")
NEPTUNE_API_KEY = os.environ.get("NEPTUNE_API_KEY", "")
WHISPER_HOST = os.environ.get("WHISPER_HOST", "whisper")
WHISPER_PORT = int(os.environ.get("WHISPER_PORT", "10300"))
VISION_PORT = int(os.environ.get("VISION_PORT", "8090"))
SAFE_EVENT_FILE_RE = re.compile(r"^evt_\d+\.jpg$")

DEFAULT_CONFIG = {
    "enabled": True,
    "passcode": [1, 2, 3, 4],
    "target_door": "door1",
    "camera_entity": os.environ.get("VISION_CAMERA_ENTITY", "camera.front_entry_door"),
    "rtsp_url": os.environ.get("VISION_RTSP_URL", ""),
    "wake_gesture": 0,
    "wake_hold_seconds": 1.0,
    "min_hand_scale": 0.15,
    "require_voice": False,
    "voice_passphrase": "open door",
    "voice_listen_seconds": 4.5,
    "pin_window_seconds": 60.0,
    "outdoor_chime": True,
    "announce_start_hour": 10,
    "announce_end_hour": 23,
    "hold_seconds": 0.6,
    "reset_seconds": 0.35,
    "require_reset_between_all": False,
    "sequence_timeout": 60.0,
    "max_attempts": 3,
    "lockout_seconds": 120.0,
    "unlock_cooldown": 6.0,
}

state_lock = threading.Lock()
frame_cond = threading.Condition()
config = dict(DEFAULT_CONFIG)
active_stream_clients = 0

runtime_state = {
    "status": "armed",  # armed | disabled | listening_voice | collecting | locked_out | unlocked
    "current_fingers": None,
    "palm_scale": 0.0,
    "finger_mask": [False, False, False, False, False],
    "hand_detected": False,
    "entered": [],
    "hold_progress": 0.0,
    "needs_reset": False,
    "last_digit_committed": None,
    "last_transcript": "",
    "failed_attempts": 0,
    "lockout_until": 0.0,
    "cooldown_until": 0.0,
    "pin_deadline": 0.0,
    "voice_job_active": False,
    "voice_result": None,  # None or {"ok": bool, "transcript": str, "frame": ndarray}
    "last_unlock": None,
    "last_error": "",
    "camera_ok": False,
    "source_mode": "sleeping",
    "frames_processed": 0,
    "fps": 0.0,
    "latest_jpeg": b"",
    "frame_seq": 0,
}


class RTSPGrabber:
    """Continuously drains RTSP frames when active; releases socket completely when idle/disabled."""

    def __init__(self):
        self._lock = threading.Lock()
        self._url = ""
        self._latest_frame = None
        self._latest_ts = 0.0
        self._error = ""
        self._thread = None

    def configure(self, rtsp_url: str):
        rtsp_url = (rtsp_url or "").strip()
        with self._lock:
            if rtsp_url == self._url and (not rtsp_url or (self._thread and self._thread.is_alive())):
                return
            self._url = rtsp_url
            if not rtsp_url:
                self._latest_frame = None
                self._latest_ts = 0.0
                self._error = ""
                return
            if self._thread is None or not self._thread.is_alive():
                self._thread = threading.Thread(target=self._run, daemon=True)
                self._thread.start()

    def get_latest(self):
        with self._lock:
            if self._latest_frame is None:
                return None, self._error or "Connecting to RTSP stream..."
            if (time.time() - self._latest_ts) > 4.0:
                return None, "RTSP stream stalled"
            return self._latest_frame.copy(), ""

    def _run(self):
        cap = None
        active_url = ""
        while True:
            with self._lock:
                url = self._url
            if not url:
                if cap is not None:
                    cap.release()
                    cap = None
                    active_url = ""
                time.sleep(0.3)
                continue

            if cap is None or active_url != url:
                if cap is not None:
                    cap.release()
                cap = cv2.VideoCapture(url, cv2.CAP_FFMPEG)
                try:
                    cap.set(cv2.CAP_PROP_BUFFERSIZE, 1)
                except Exception:
                    pass
                active_url = url
                if not cap.isOpened():
                    with self._lock:
                        self._error = "Failed to open RTSP stream"
                    cap.release()
                    cap = None
                    time.sleep(1.5)
                    continue

            ok, frm = cap.read()
            if ok and frm is not None:
                with self._lock:
                    self._latest_frame = frm
                    self._latest_ts = time.time()
                    self._error = ""
            else:
                with self._lock:
                    self._error = "RTSP frame read failed"
                cap.release()
                cap = None
                time.sleep(0.8)


rtsp_grabber = RTSPGrabber()


def sanitize_passcode(raw):
    if isinstance(raw, str):
        tokens = [int(ch) for ch in raw if ch.isdigit()]
    elif isinstance(raw, list):
        tokens = []
        for item in raw:
            try:
                tokens.append(int(item))
            except Exception:
                pass
    else:
        return None
    valid = [d for d in tokens if 1 <= d <= 5]
    if 3 <= len(valid) <= 8:
        return valid
    return None


def load_config():
    global config
    base = dict(DEFAULT_CONFIG)
    try:
        if os.path.exists(CONFIG_PATH):
            with open(CONFIG_PATH, "r", encoding="utf-8") as f:
                saved = json.load(f)
            if isinstance(saved, dict):
                base = merge_config(base, saved)
    except Exception as exc:
        print(f"[Vision] Failed to load config: {exc}")
    if not base.get("rtsp_url") and os.environ.get("VISION_RTSP_URL"):
        base["rtsp_url"] = os.environ["VISION_RTSP_URL"].strip()
    config = base


def merge_config(base, patch):
    nxt = dict(base)
    for bool_k in ("enabled", "require_reset_between_all", "require_voice", "outdoor_chime"):
        if isinstance(patch.get(bool_k), bool):
            nxt[bool_k] = patch[bool_k]

    if "passcode" in patch:
        pc = sanitize_passcode(patch["passcode"])
        if pc:
            nxt["passcode"] = pc
    if patch.get("target_door") in ("door1", "door2", "all"):
        nxt["target_door"] = patch["target_door"]
    if isinstance(patch.get("camera_entity"), str) and patch["camera_entity"].strip():
        nxt["camera_entity"] = patch["camera_entity"].strip()
    if isinstance(patch.get("rtsp_url"), str):
        nxt["rtsp_url"] = patch["rtsp_url"].strip()
    if isinstance(patch.get("voice_passphrase"), str) and patch["voice_passphrase"].strip():
        nxt["voice_passphrase"] = patch["voice_passphrase"].strip().lower()[:60]
    if patch.get("wake_gesture") in (0, 5):
        nxt["wake_gesture"] = int(patch["wake_gesture"])

    for key, lo, hi in [
        ("hold_seconds", 0.25, 2.5),
        ("reset_seconds", 0.15, 2.0),
        ("wake_hold_seconds", 0.4, 3.0),
        ("min_hand_scale", 0.05, 0.4),
        ("voice_listen_seconds", 2.0, 8.0),
        ("pin_window_seconds", 10.0, 120.0),
        ("sequence_timeout", 10.0, 120.0),
        ("lockout_seconds", 15.0, 600.0),
        ("unlock_cooldown", 2.0, 30.0),
    ]:
        if key in patch:
            try:
                val = float(patch[key])
                if lo <= val <= hi:
                    nxt[key] = round(val, 2)
            except Exception:
                pass

    for key, lo, hi in [
        ("max_attempts", 1, 10),
        ("announce_start_hour", 0, 23),
        ("announce_end_hour", 0, 24),
    ]:
        if key in patch:
            try:
                iv = int(patch[key])
                if lo <= iv <= hi:
                    nxt[key] = iv
            except Exception:
                pass
    return nxt


def persist_config(cfg):
    try:
        os.makedirs(os.path.dirname(CONFIG_PATH), exist_ok=True)
        tmp = CONFIG_PATH + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(cfg, f, indent=2)
        os.replace(tmp, CONFIG_PATH)
    except Exception as exc:
        print(f"[Vision] Failed to persist config: {exc}")


def dist2d(a, b):
    return math.hypot(a.x - b.x, a.y - b.y)


def joint_angle_deg(a, b, c):
    v1x, v1y = a.x - b.x, a.y - b.y
    v2x, v2y = c.x - b.x, c.y - b.y
    n1 = math.hypot(v1x, v1y)
    n2 = math.hypot(v2x, v2y)
    if n1 < 1e-6 or n2 < 1e-6:
        return 0.0
    cos_ang = max(-1.0, min(1.0, (v1x * v2x + v1y * v2y) / (n1 * n2)))
    return math.degrees(math.acos(cos_ang))


def detect_raised_fingers(hand_landmarks):
    """Returns (raised_count, [T, I, M, R, P], palm_scale)."""
    lm = hand_landmarks.landmark
    wrist = lm[0]
    palm_scale = max(dist2d(wrist, lm[9]), 1e-4)

    thumb_angle = joint_angle_deg(lm[2], lm[3], lm[4])
    thumb_abducted = dist2d(lm[4], lm[17]) > dist2d(lm[3], lm[17]) * 1.03
    thumb_away_from_palm = (
        dist2d(lm[4], lm[9]) > dist2d(lm[2], lm[9]) * 0.95
        and dist2d(lm[4], lm[5]) > 0.36 * palm_scale
    )
    thumb_strong_open = dist2d(lm[4], lm[17]) > dist2d(lm[3], lm[17]) * 1.10
    thumb_up = thumb_strong_open or (thumb_angle >= 140.0 and (thumb_abducted or thumb_away_from_palm))

    mask = [thumb_up]
    for mcp_idx, pip_idx, tip_idx in [(5, 6, 8), (9, 10, 12), (13, 14, 16), (17, 18, 20)]:
        tip_further = dist2d(lm[tip_idx], wrist) > dist2d(lm[pip_idx], wrist) * 1.06
        finger_straight = joint_angle_deg(lm[mcp_idx], lm[pip_idx], lm[tip_idx]) >= 125.0
        mask.append(bool(tip_further and finger_straight))

    return sum(1 for m in mask if m), mask, round(palm_scale, 3)


def fetch_ha_snapshot(camera_entity):
    if not HA_URL or not HA_TOKEN or not camera_entity:
        raise RuntimeError("Missing HOMEASSISTANT_URL, HOMEASSISTANT_TOKEN, or camera_entity")
    url = f"{HA_URL}/api/camera_proxy/{urllib.parse.quote(camera_entity)}"
    req = urllib.request.Request(url, headers={"Authorization": f"Bearer {HA_TOKEN}"})
    with urllib.request.urlopen(req, timeout=2.5) as resp:
        raw = resp.read()
    arr = np.frombuffer(raw, dtype=np.uint8)
    frame = cv2.imdecode(arr, cv2.IMREAD_COLOR)
    if frame is None:
        raise RuntimeError("Failed to decode JPEG from Home Assistant camera_proxy")
    return frame


def synthesize_ulaw_tones(freqs_ms):
    """Synthesizes clean G.711 mu-law (8 kHz mono) tone sequence from [(freq_hz, duration_ms), ...]."""
    sample_rate = 8000
    pcm_samples = []
    for freq, dur_ms in freqs_ms:
        n_samples = int(sample_rate * dur_ms / 1000.0)
        for i in range(n_samples):
            if freq <= 0:
                val = 0
            else:
                env = min(1.0, i / 80.0, max(0.0, (n_samples - i) / 80.0))
                val = int(24000 * env * math.sin(2.0 * math.pi * freq * i / sample_rate))
            pcm_samples.append(struct.pack("<h", val))
    return audioop.lin2ulaw(b"".join(pcm_samples), 2)


def _extract_hikvision_target(rtsp_url):
    try:
        parsed = urllib.parse.urlparse(rtsp_url or "")
        if parsed.hostname and parsed.username and parsed.password:
            return parsed.hostname, parsed.username, parsed.password
    except Exception:
        pass
    host = os.environ.get("HIKVISION_DOOR1_HOST", "192.168.1.39")
    user = os.environ.get("HIKVISION_USER", "admin")
    pw = os.environ.get("HIKVISION_PASS", "")
    return host, user, pw


chime_lock = threading.Lock()


def _parse_digest_challenge(header_val):
    params = {}
    for key in ("realm", "nonce", "qop", "opaque"):
        m = re.search(rf'{key}="([^"]*)"', header_val or "")
        if m:
            params[key] = m.group(1)
    return params


def _build_digest_auth(method, uri, user, pw, challenge):
    realm = challenge.get("realm", "")
    nonce = challenge.get("nonce", "")
    qop = "auth" if "auth" in challenge.get("qop", "") else ""
    opaque = challenge.get("opaque", "")
    ha1 = hashlib.md5(f"{user}:{realm}:{pw}".encode("utf-8")).hexdigest()
    ha2 = hashlib.md5(f"{method}:{uri}".encode("utf-8")).hexdigest()
    if qop:
        nc = "00000001"
        cnonce = "a1b2c3d4"
        resp = hashlib.md5(f"{ha1}:{nonce}:{nc}:{cnonce}:{qop}:{ha2}".encode("utf-8")).hexdigest()
        auth = (
            f'Digest username="{user}", realm="{realm}", nonce="{nonce}", '
            f'uri="{uri}", qop={qop}, nc={nc}, cnonce="{cnonce}", response="{resp}"'
        )
    else:
        resp = hashlib.md5(f"{ha1}:{nonce}:{ha2}".encode("utf-8")).hexdigest()
        auth = f'Digest username="{user}", realm="{realm}", nonce="{nonce}", uri="{uri}", response="{resp}"'
    if opaque:
        auth += f', opaque="{opaque}"'
    return auth


def play_outdoor_chime_async(pattern_name, rtsp_url):
    """Plays short non-blocking G.711ulaw chime on the DS-KD8003 outdoor speaker via pre-signed Digest raw socket."""
    patterns = {
        "wake": [(880, 140), (0, 40), (1318, 180)],
        "voice_ok": [(1046, 110), (0, 30), (1318, 160)],
        "digit": [(1046, 160)],
        "unlock": [(880, 110), (1175, 110), (1568, 220)],
        "error": [(440, 180), (0, 50), (330, 260)],
    }
    tones = patterns.get(pattern_name)
    if not tones:
        return

    def _send():
        host, user, pw = _extract_hikvision_target(rtsp_url)
        if not host or not pw:
            return
        with chime_lock:
            auth = HTTPDigestAuth(user, pw)
            base = f"http://{host}/ISAPI/System/TwoWayAudio/channels/1"
            sid = ""
            sock = None
            try:
                r1 = requests.put(f"{base}/open", auth=auth, timeout=2.5)
                m = re.search(r"<sessionId>([^<]+)</sessionId>", r1.text or "")
                sid = m.group(1) if m else ""

                www_auth = ""
                if r1.history:
                    www_auth = r1.history[0].headers.get("WWW-Authenticate", "")
                if not www_auth:
                    probe = requests.get(f"{base}/open", timeout=2.0)
                    www_auth = probe.headers.get("WWW-Authenticate", "")
                challenge = _parse_digest_challenge(www_auth)

                padded = [(0, 120)] + list(tones) + [(0, 200)]
                ulaw = synthesize_ulaw_tones(padded)
                uri = "/ISAPI/System/TwoWayAudio/channels/1/audioData"
                if sid:
                    uri += f"?sessionId={sid}"

                auth_hdr = _build_digest_auth("PUT", uri, user, pw, challenge)
                req_head = (
                    f"PUT {uri} HTTP/1.1\r\n"
                    f"Host: {host}\r\n"
                    f"Authorization: {auth_hdr}\r\n"
                    f"Content-Type: application/octet-stream\r\n"
                    f"Content-Length: {len(ulaw)}\r\n"
                    f"Connection: close\r\n\r\n"
                ).encode("ascii")

                sock = socket.create_connection((host, 80), timeout=2.5)
                sock.sendall(req_head)
                for idx in range(0, len(ulaw), 160):
                    sock.sendall(ulaw[idx : idx + 160])
                    time.sleep(0.018)
                time.sleep(0.15)
                print(f"[Vision] Outdoor chime ({pattern_name}) streamed {len(ulaw)} bytes (sid={bool(sid)})")
            except Exception as exc:
                print(f"[Vision] Outdoor chime ({pattern_name}) skipped: {exc}")
            finally:
                if sock is not None:
                    try:
                        sock.close()
                    except Exception:
                        pass
                try:
                    params = {"sessionId": sid} if sid else None
                    requests.put(f"{base}/close", params=params, auth=auth, timeout=2.0)
                except Exception:
                    pass

    threading.Thread(target=_send, daemon=True).start()


def transcribe_pcm_wyoming(pcm_bytes):
    """Streams 16kHz 16-bit mono PCM over TCP to Wyoming Whisper and returns transcript."""
    if not pcm_bytes or len(pcm_bytes) < 640:
        return ""
    sock = socket.create_connection((WHISPER_HOST, WHISPER_PORT), timeout=8.0)
    try:
        def send_event(ev_type, data=None, payload=b""):
            hdr = {"type": ev_type}
            data_bytes = b""
            if data:
                data_bytes = json.dumps(data).encode("utf-8")
                hdr["data_length"] = len(data_bytes)
            if payload:
                hdr["payload_length"] = len(payload)
            sock.sendall((json.dumps(hdr) + "\n").encode("utf-8") + data_bytes + payload)

        send_event("transcribe", {"language": "en"})
        send_event("audio-start", {"rate": 16000, "width": 2, "channels": 1})
        for i in range(0, len(pcm_bytes), 4096):
            send_event("audio-chunk", {"rate": 16000, "width": 2, "channels": 1}, pcm_bytes[i : i + 4096])
        send_event("audio-stop")

        buf = b""
        while True:
            nl = buf.find(b"\n")
            while nl == -1:
                chunk = sock.recv(4096)
                if not chunk:
                    return ""
                buf += chunk
                nl = buf.find(b"\n")
            line = buf[:nl].decode("utf-8", errors="replace").strip()
            buf = buf[nl + 1 :]
            if not line:
                continue
            hdr = json.loads(line)
            dlen = int(hdr.get("data_length") or 0)
            plen = int(hdr.get("payload_length") or 0)
            while len(buf) < dlen + plen:
                chunk = sock.recv(4096)
                if not chunk:
                    return ""
                buf += chunk
            data_obj = hdr.get("data") or {}
            if dlen > 0:
                extra = json.loads(buf[:dlen].decode("utf-8", errors="replace"))
                if isinstance(extra, dict):
                    data_obj.update(extra)
            buf = buf[dlen + plen :]
            if hdr.get("type") == "transcript":
                return str(data_obj.get("text") or "").strip()
    finally:
        sock.close()


def matches_voice_passphrase(heard, expected):
    norm_heard = re.sub(r"[^a-z0-9\s]", "", (heard or "").lower())
    norm_heard = re.sub(r"\b(the|a|please)\b", " ", norm_heard)
    norm_heard = re.sub(r"\s+", " ", norm_heard).strip()

    norm_exp = re.sub(r"[^a-z0-9\s]", "", (expected or "open door").lower())
    norm_exp = re.sub(r"\b(the|a|please)\b", " ", norm_exp)
    norm_exp = re.sub(r"\s+", " ", norm_exp).strip()
    if not norm_exp:
        return True
    return norm_exp in norm_heard


def save_event_snapshot(frame, label_text):
    try:
        os.makedirs(EVENTS_DIR, exist_ok=True)
        ts_ms = int(time.time() * 1000)
        filename = f"evt_{ts_ms}.jpg"
        out = frame.copy()
        cv2.rectangle(out, (0, 0), (out.shape[1], 34), (10, 16, 28), -1)
        cv2.putText(out, label_text[:54], (10, 23), cv2.FONT_HERSHEY_SIMPLEX, 0.58, (0, 210, 255), 2, cv2.LINE_AA)
        cv2.imwrite(os.path.join(EVENTS_DIR, filename), out, [int(cv2.IMWRITE_JPEG_QUALITY), 82])

        files = sorted(f for f in os.listdir(EVENTS_DIR) if SAFE_EVENT_FILE_RE.match(f))
        for old in files[:-30]:
            try:
                os.remove(os.path.join(EVENTS_DIR, old))
            except Exception:
                pass
        return filename
    except Exception as exc:
        print(f"[Vision] Snapshot save error: {exc}")
        return ""


def post_backend_event(event_type, message, snapshot_file="", transcript="", cfg=None):
    cfg = cfg or config
    payload = json.dumps({
        "type": event_type,
        "message": message,
        "snapshot": snapshot_file,
        "transcript": transcript,
        "announceStartHour": cfg.get("announce_start_hour", 10),
        "announceEndHour": cfg.get("announce_end_hour", 23),
        "timestamp": int(time.time() * 1000),
    }).encode("utf-8")
    headers = {"Content-Type": "application/json"}
    if NEPTUNE_API_KEY:
        headers["X-API-Key"] = NEPTUNE_API_KEY
    req = urllib.request.Request(f"{BACKEND_URL}/api/vision/event", data=payload, headers=headers, method="POST")

    def _send():
        try:
            urllib.request.urlopen(req, timeout=4.0).read()
        except Exception as exc:
            print(f"[Vision] Event report ({event_type}) skipped: {exc}")

    threading.Thread(target=_send, daemon=True).start()


def post_guest_scan(code, snapshot_file=""):
    url = f"{BACKEND_URL}/api/vision/guest-scan"
    payload = json.dumps({"code": code, "snapshot": snapshot_file}).encode("utf-8")
    headers = {"Content-Type": "application/json"}
    if NEPTUNE_API_KEY:
        headers["X-API-Key"] = NEPTUNE_API_KEY
    req = urllib.request.Request(url, data=payload, headers=headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=5.0) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except Exception as exc:
        print(f"[Vision] Guest scan verify error: {exc}")
        return {"allowed": False, "reason": str(exc)}


def _send_unlock_request(target_door):
    url = f"{BACKEND_URL}/api/door/unlock"
    payload = json.dumps({"door": target_door}).encode("utf-8")
    headers = {"Content-Type": "application/json"}
    if NEPTUNE_API_KEY:
        headers["X-API-Key"] = NEPTUNE_API_KEY
    req = urllib.request.Request(url, data=payload, headers=headers, method="POST")
    with urllib.request.urlopen(req, timeout=5.0) as resp:
        body = json.loads(resp.read().decode("utf-8"))
        return bool(body.get("success", True)), body.get("speech", "Unlocked")


def trigger_door_unlock(target_door, double_pulse=True):
    # Ensure any in-progress outdoor chime has closed TwoWayAudio before hitting Hikvision relay
    with chime_lock:
        pass
    try:
        ok, msg = _send_unlock_request(target_door)
    except Exception as exc:
        ok, msg = False, str(exc)

    if double_pulse:
        def _second_pulse():
            with chime_lock:
                pass
            try:
                ok2, msg2 = _send_unlock_request(target_door)
                print(f"[Vision] Confirmation unlock pulse for {target_door}: ok={ok2} ({msg2})")
            except Exception as exc2:
                print(f"[Vision] Confirmation unlock pulse failed for {target_door}: {exc2}")

        threading.Timer(2.5, _second_pulse).start()

    return ok, msg


def start_voice_verification(rtsp_url, duration_sec, expected_phrase, latest_frame):
    def _worker():
        heard = ""
        ok = False
        if rtsp_url:
            try:
                proc = subprocess.run(
                    [
                        "ffmpeg",
                        "-hide_banner",
                        "-loglevel",
                        "error",
                        "-rtsp_transport",
                        "tcp",
                        "-i",
                        rtsp_url,
                        "-t",
                        str(duration_sec),
                        "-vn",
                        "-ar",
                        "16000",
                        "-ac",
                        "1",
                        "-f",
                        "s16le",
                        "pipe:1",
                    ],
                    capture_output=True,
                    timeout=duration_sec + 5.0,
                )
                if proc.stdout:
                    heard = transcribe_pcm_wyoming(proc.stdout)
                    ok = matches_voice_passphrase(heard, expected_phrase)
            except Exception as exc:
                print(f"[Vision] Voice listen error: {exc}")
        with state_lock:
            runtime_state["voice_result"] = {
                "ok": ok,
                "transcript": heard,
                "frame": latest_frame,
            }
            runtime_state["voice_job_active"] = False

    threading.Thread(target=_worker, daemon=True).start()


def annotate_frame(frame, hand_landmarks_list, drawer, styles, snapshot_info):
    out = frame.copy()
    h, w = out.shape[:2]

    if hand_landmarks_list:
        for hlm in hand_landmarks_list:
            drawer.draw_landmarks(
                out,
                hlm,
                mp.solutions.hands.HAND_CONNECTIONS,
                styles.get_default_hand_landmarks_style(),
                styles.get_default_hand_connections_style(),
            )

    qr_pts = snapshot_info.get("qr_pts")
    if qr_pts is not None and len(qr_pts) > 0:
        pts = np.int32(qr_pts).reshape(-1, 2)
        cv2.polylines(out, [pts], True, (0, 220, 255), 3)

    overlay = out.copy()
    cv2.rectangle(overlay, (0, 0), (w, 58), (10, 16, 28), -1)
    cv2.addWeighted(overlay, 0.72, out, 0.28, 0, out)

    status = snapshot_info["status"].upper()
    fingers = snapshot_info["fingers"]
    finger_mask = snapshot_info.get("finger_mask") or [False, False, False, False, False]
    entered = snapshot_info["entered"]
    total = snapshot_info["passcode_len"]
    prog = snapshot_info["hold_progress"]
    fps_val = snapshot_info.get("fps", 0.0)
    palm_scale = snapshot_info.get("palm_scale", 0.0)

    f_txt = f"F:{fingers} ({palm_scale:.2f})" if fingers is not None else "No Close Hand"
    dots = " ".join(["*" if i < len(entered) else "-" for i in range(total)])
    banner_color = (16, 185, 129) if status == "UNLOCKED" else (
        (239, 68, 68) if status == "LOCKED_OUT" else ((245, 158, 11) if status == "LISTENING_VOICE" else (0, 210, 255))
    )

    cv2.putText(out, f"{status} | {f_txt} | {fps_val:.0f} FPS", (10, 21), cv2.FONT_HERSHEY_SIMPLEX, 0.52, banner_color, 2, cv2.LINE_AA)
    cv2.putText(out, f"PIN: [{dots}] ({len(entered)}/{total})", (10, 45), cv2.FONT_HERSHEY_SIMPLEX, 0.48, (235, 240, 248), 1, cv2.LINE_AA)

    labels = ["T", "I", "M", "R", "P"]
    base_x = max(250, w - 115)
    for idx, ch in enumerate(labels):
        col = (16, 185, 129) if (fingers is not None and finger_mask[idx]) else (100, 116, 139)
        cv2.putText(out, ch, (base_x + idx * 20, 45), cv2.FONT_HERSHEY_SIMPLEX, 0.52, col, 2, cv2.LINE_AA)

    if prog > 0:
        bar_w = int((w - 20) * min(1.0, prog))
        cv2.rectangle(out, (10, 54), (10 + bar_w, 58), (16, 185, 129), -1)

    ok, enc = cv2.imencode(".jpg", out, [int(cv2.IMWRITE_JPEG_QUALITY), 75])
    return enc.tobytes() if ok else b""


def vision_loop():
    mp_hands = mp.solutions.hands
    drawer = mp.solutions.drawing_utils
    styles = mp.solutions.drawing_styles

    hands = mp_hands.Hands(
        static_image_mode=False,
        max_num_hands=1,
        model_complexity=0,
        min_detection_confidence=0.6,
        min_tracking_confidence=0.55,
    )

    qr_detector = cv2.QRCodeDetector()
    finger_history = deque(maxlen=3)
    wake_since = None
    candidate_digit = None
    candidate_since = 0.0
    reset_since = None
    last_activity = 0.0
    last_qr_scan_ts = 0.0
    qr_frame_counter = 0
    fps_counter = 0
    fps_window_start = time.time()

    while True:
        loop_start = time.time()
        with state_lock:
            cfg = dict(config)
            streaming_active = active_stream_clients > 0

        enabled = cfg["enabled"]
        passcode = cfg["passcode"]
        passcode_len = len(passcode)
        rtsp_url = (cfg.get("rtsp_url") or "").strip()

        # Release RTSP socket completely when disabled and preview is closed
        if not enabled and not streaming_active:
            rtsp_grabber.configure("")
            with state_lock:
                runtime_state["status"] = "disabled"
                runtime_state["source_mode"] = "sleeping"
                runtime_state["camera_ok"] = False
                runtime_state["current_fingers"] = None
                runtime_state["finger_mask"] = [False, False, False, False, False]
                runtime_state["hand_detected"] = False
                runtime_state["entered"] = []
                runtime_state["hold_progress"] = 0.0
                runtime_state["needs_reset"] = False
                runtime_state["fps"] = 0.0
            wake_since = None
            time.sleep(0.75)
            continue

        rtsp_grabber.configure(rtsp_url)
        frame = None
        cam_err = ""
        if rtsp_url:
            frame, cam_err = rtsp_grabber.get_latest()
        else:
            try:
                frame = fetch_ha_snapshot(cfg["camera_entity"])
            except Exception as exc:
                cam_err = str(exc)

        if frame is None:
            with state_lock:
                runtime_state["camera_ok"] = False
                runtime_state["last_error"] = cam_err
                runtime_state["source_mode"] = "rtsp" if rtsp_url else "ha_proxy"
            time.sleep(0.35 if rtsp_url else 1.2)
            continue

        now = time.time()
        qr_pts = None
        qr_frame_counter += 1
        if enabled and (qr_frame_counter % 3 == 0) and (now - last_qr_scan_ts >= 6.0):
            with state_lock:
                qr_blocked = runtime_state["lockout_until"] > now or runtime_state["cooldown_until"] > now
            if not qr_blocked:
                try:
                    qr_data, detected_pts, _ = qr_detector.detectAndDecode(frame)
                    if detected_pts is not None:
                        qr_pts = detected_pts
                    if qr_data and qr_data.strip():
                        last_qr_scan_ts = now
                        code_str = qr_data.strip()
                        snap = save_event_snapshot(frame, f"QR SCAN: {code_str[:24]}")
                        scan_res = post_guest_scan(code_str, snap)
                        if scan_res.get("allowed"):
                            print(f"[Vision] Guest QR accepted: {scan_res.get('guestName')} -> unlocking")
                            if cfg["outdoor_chime"]:
                                play_outdoor_chime_async("unlock", rtsp_url)
                            with state_lock:
                                runtime_state["cooldown_until"] = now + cfg["unlock_cooldown"]
                                runtime_state["status"] = "unlocked"
                                runtime_state["last_unlock"] = {
                                    "timestamp": int(now * 1000),
                                    "door": scan_res.get("door", cfg["target_door"]),
                                    "success": True,
                                    "message": f"Guest {scan_res.get('guestName', 'Pass')}",
                                }
                        else:
                            print(f"[Vision] Invalid Guest QR: {code_str}")
                            if cfg["outdoor_chime"]:
                                play_outdoor_chime_async("error", rtsp_url)
                except Exception as exc:
                    if "contourArea(src_points)" not in str(exc):
                        print(f"[Vision] QR decode skipped: {exc}")

        rgb = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
        results = hands.process(rgb)
        hand_list = results.multi_hand_landmarks or []
        palm_scale = 0.0
        if hand_list:
            raw_fingers, finger_mask, palm_scale = detect_raised_fingers(hand_list[0])
            if palm_scale >= cfg["min_hand_scale"]:
                finger_history.append(raw_fingers)
                fingers = Counter(finger_history).most_common(1)[0][0]
            else:
                finger_history.clear()
                fingers = None
                finger_mask = [False, False, False, False, False]
        else:
            finger_history.clear()
            fingers = None
            finger_mask = [False, False, False, False, False]

        with state_lock:
            runtime_state["source_mode"] = "rtsp" if rtsp_url else "ha_proxy"
            runtime_state["finger_mask"] = finger_mask
            runtime_state["palm_scale"] = palm_scale
            hold_prog = 0.0

            # Handle completed async voice check if present
            vres = runtime_state.get("voice_result")
            if vres is not None:
                runtime_state["voice_result"] = None
                heard = vres.get("transcript") or ""
                runtime_state["last_transcript"] = heard
                snap_ref = vres.get("frame") if vres.get("frame") is not None else frame
                if vres.get("ok"):
                    snap = save_event_snapshot(snap_ref, f"VOICE OK: {heard}")
                    post_backend_event("voice_ok", f'Voice matched: "{heard}"', snap, heard, cfg)
                    if cfg["outdoor_chime"]:
                        play_outdoor_chime_async("voice_ok", rtsp_url)
                    runtime_state["status"] = "collecting"
                    runtime_state["pin_deadline"] = now + cfg["pin_window_seconds"]
                    runtime_state["entered"] = []
                    runtime_state["needs_reset"] = True
                    runtime_state["last_digit_committed"] = None
                    last_activity = now
                    reset_since = None
                else:
                    runtime_state["failed_attempts"] += 1
                    snap = save_event_snapshot(snap_ref, f"VOICE DENIED: {heard or 'silence'}")
                    post_backend_event("voice_failed", f'Voice rejected (heard: "{heard or "nothing"}")', snap, heard, cfg)
                    if cfg["outdoor_chime"]:
                        play_outdoor_chime_async("error", rtsp_url)
                    if runtime_state["failed_attempts"] >= cfg["max_attempts"]:
                        runtime_state["lockout_until"] = now + cfg["lockout_seconds"]
                        runtime_state["failed_attempts"] = 0
                        runtime_state["status"] = "locked_out"
                        post_backend_event("lockout", "Front door hand/voice unlock locked out", snap, heard, cfg)
                    else:
                        runtime_state["status"] = "armed"

            st = runtime_state["status"]
            if not enabled:
                runtime_state["status"] = "disabled"
                runtime_state["current_fingers"] = fingers
                runtime_state["hand_detected"] = fingers is not None
                entered_snap = []
                status_snap = "disabled"
            elif runtime_state["lockout_until"] > now:
                runtime_state["status"] = "locked_out"
                runtime_state["current_fingers"] = fingers
                runtime_state["hand_detected"] = fingers is not None
                entered_snap = list(runtime_state["entered"])
                status_snap = "locked_out"
            elif runtime_state["cooldown_until"] > now:
                runtime_state["status"] = "unlocked"
                runtime_state["current_fingers"] = fingers
                runtime_state["hand_detected"] = fingers is not None
                hold_prog = 1.0
                runtime_state["hold_progress"] = 1.0
                entered_snap = list(runtime_state["entered"])
                status_snap = "unlocked"
            elif st == "listening_voice":
                runtime_state["current_fingers"] = fingers
                runtime_state["hand_detected"] = fingers is not None
                entered_snap = []
                status_snap = "listening_voice"
            elif st == "collecting":
                if now > runtime_state["pin_deadline"] or (runtime_state["entered"] and (now - last_activity > cfg["sequence_timeout"])):
                    snap = save_event_snapshot(frame, "PIN WINDOW TIMED OUT")
                    post_backend_event("unlock_failed", "Hand-sign PIN entry timed out", snap, "", cfg)
                    if cfg["outdoor_chime"]:
                        play_outdoor_chime_async("error", rtsp_url)
                    runtime_state["entered"] = []
                    runtime_state["needs_reset"] = False
                    runtime_state["last_digit_committed"] = None
                    runtime_state["status"] = "armed"
                    candidate_digit = None
                else:
                    is_reset_pose = fingers is None or fingers == 0
                    if runtime_state["needs_reset"]:
                        if is_reset_pose:
                            if reset_since is None:
                                reset_since = now
                            elif (now - reset_since) >= cfg["reset_seconds"]:
                                runtime_state["needs_reset"] = False
                                runtime_state["last_digit_committed"] = None
                                reset_since = None
                                candidate_digit = None
                        else:
                            reset_since = None

                    if not runtime_state["needs_reset"] and fingers is not None and 1 <= fingers <= 5:
                        last_dig = runtime_state["last_digit_committed"]
                        next_idx = len(runtime_state["entered"])
                        if last_dig is not None and fingers == last_dig and next_idx < passcode_len:
                            runtime_state["needs_reset"] = True
                            reset_since = None
                            candidate_digit = None
                        else:
                            if fingers != candidate_digit:
                                candidate_digit = fingers
                                candidate_since = now
                            held = now - candidate_since
                            hold_prog = min(1.0, held / max(0.1, cfg["hold_seconds"]))
                            if held >= cfg["hold_seconds"]:
                                runtime_state["entered"].append(fingers)
                                runtime_state["last_digit_committed"] = fingers
                                last_activity = now
                                candidate_digit = None
                                hold_prog = 0.0
                                nxt_i = len(runtime_state["entered"])
                                print(f"[Vision] Digit committed: {fingers} ({nxt_i}/{passcode_len})")
                                if cfg["require_reset_between_all"] or (nxt_i < passcode_len and passcode[nxt_i] == fingers):
                                    runtime_state["needs_reset"] = True
                                    reset_since = None

                                if len(runtime_state["entered"]) >= passcode_len:
                                    if runtime_state["entered"][:passcode_len] == passcode:
                                        print(f"[Vision] Hand-sign PIN matched! Unlocking {cfg['target_door']}")
                                        runtime_state["failed_attempts"] = 0
                                        runtime_state["cooldown_until"] = now + cfg["unlock_cooldown"]
                                        runtime_state["status"] = "unlocked"
                                        frame_copy = frame.copy()
                                        transcript_copy = runtime_state["last_transcript"]
                                        cfg_copy = dict(cfg)
                                        def _do_unlock_async(fc=frame_copy, tc=transcript_copy, cc=cfg_copy, ru=rtsp_url, ts=now):
                                            ok, msg = trigger_door_unlock(cc["target_door"])
                                            snap = save_event_snapshot(fc, f"UNLOCKED: {cc['target_door']}")
                                            post_backend_event("unlock_success", f"Front door unlocked via Smart Access ({msg})", snap, tc, cc)
                                            if cc["outdoor_chime"]:
                                                play_outdoor_chime_async("unlock", ru)
                                            with state_lock:
                                                runtime_state["last_unlock"] = {"timestamp": int(ts * 1000), "door": cc["target_door"], "success": ok, "message": msg}
                                        threading.Thread(target=_do_unlock_async, daemon=True).start()
                                    else:
                                        runtime_state["failed_attempts"] += 1
                                        attempts = runtime_state["failed_attempts"]
                                        is_lockout = attempts >= cfg["max_attempts"]
                                        frame_copy = frame.copy()
                                        transcript_copy = runtime_state["last_transcript"]
                                        cfg_copy = dict(cfg)
                                        def _do_fail_async(fc=frame_copy, tc=transcript_copy, cc=cfg_copy, att=attempts, lock=is_lockout):
                                            snap = save_event_snapshot(fc, f"WRONG PIN ({att}/{cc['max_attempts']})")
                                            post_backend_event("unlock_failed", f"Wrong hand-sign PIN ({att}/{cc['max_attempts']})", snap, tc, cc)
                                            if lock:
                                                post_backend_event("lockout", "Smart Access locked out after failed attempts", snap, tc, cc)
                                        threading.Thread(target=_do_fail_async, daemon=True).start()
                                        if cfg["outdoor_chime"]:
                                            play_outdoor_chime_async("error", rtsp_url)
                                        runtime_state["entered"] = []
                                        runtime_state["last_digit_committed"] = None
                                        runtime_state["needs_reset"] = False
                                        if is_lockout:
                                            runtime_state["lockout_until"] = now + cfg["lockout_seconds"]
                                            runtime_state["failed_attempts"] = 0
                                            runtime_state["status"] = "locked_out"
                                        else:
                                            runtime_state["status"] = "armed"
                                elif cfg["outdoor_chime"]:
                                    play_outdoor_chime_async("digit", rtsp_url)
                    else:
                        candidate_digit = None

                runtime_state["current_fingers"] = fingers
                runtime_state["hand_detected"] = fingers is not None
                runtime_state["hold_progress"] = round(hold_prog, 2)
                entered_snap = list(runtime_state["entered"])
                status_snap = runtime_state["status"]
            else:
                # State: ARMED -> Wait for close-range Wake Gesture (e.g. fist 0 or palm 5)
                runtime_state["status"] = "armed"
                runtime_state["entered"] = []
                if fingers is not None and fingers == cfg["wake_gesture"]:
                    if wake_since is None:
                        wake_since = now
                    held = now - wake_since
                    hold_prog = min(1.0, held / max(0.2, cfg["wake_hold_seconds"]))
                    if held >= cfg["wake_hold_seconds"]:
                        wake_since = None
                        hold_prog = 0.0
                        snap = save_event_snapshot(frame, "WAKE GESTURE DETECTED")
                        post_backend_event("wake", "Wake gesture detected at front door", snap, "", cfg)
                        if cfg["outdoor_chime"]:
                            play_outdoor_chime_async("wake", rtsp_url)
                        if cfg["require_voice"] and rtsp_url:
                            runtime_state["status"] = "listening_voice"
                            runtime_state["voice_job_active"] = True
                            runtime_state["last_transcript"] = ""
                            start_voice_verification(rtsp_url, cfg["voice_listen_seconds"], cfg["voice_passphrase"], frame.copy())
                        else:
                            runtime_state["status"] = "collecting"
                            runtime_state["pin_deadline"] = now + cfg["pin_window_seconds"]
                            runtime_state["needs_reset"] = True
                            runtime_state["last_digit_committed"] = None
                            last_activity = now
                else:
                    wake_since = None

                runtime_state["current_fingers"] = fingers
                runtime_state["hand_detected"] = fingers is not None
                runtime_state["hold_progress"] = round(hold_prog, 2)
                entered_snap = list(runtime_state["entered"])
                status_snap = runtime_state["status"]

            runtime_state["camera_ok"] = True
            runtime_state["last_error"] = ""
            runtime_state["frames_processed"] += 1
            current_fps = runtime_state["fps"]

        jpeg = annotate_frame(
            frame,
            hand_list,
            drawer,
            styles,
            {
                "status": status_snap,
                "fingers": fingers,
                "finger_mask": finger_mask,
                "entered": entered_snap,
                "passcode_len": passcode_len,
                "hold_progress": hold_prog,
                "fps": current_fps,
                "palm_scale": palm_scale,
                "qr_pts": qr_pts,
            },
        )
        fps_counter += 1
        elapsed_fps = time.time() - fps_window_start
        with state_lock:
            if elapsed_fps >= 1.5:
                runtime_state["fps"] = round(fps_counter / elapsed_fps, 1)
                fps_counter = 0
                fps_window_start = time.time()

        if jpeg:
            with frame_cond:
                runtime_state["latest_jpeg"] = jpeg
                runtime_state["frame_seq"] += 1
                frame_cond.notify_all()

        # ~20 FPS during active PIN/preview/hand, ~3.5 FPS idle wake scan
        active_boost = streaming_active or status_snap == "collecting" or fingers is not None
        target_interval = 0.048 if active_boost else 0.28
        sleep_time = target_interval - (time.time() - loop_start)
        if sleep_time > 0:
            time.sleep(sleep_time)


class VisionHandler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        return

    def _send_json(self, code, payload):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        global active_stream_clients
        if self.path == "/health":
            with state_lock:
                enabled = bool(config.get("enabled", False))
                source_mode = runtime_state.get("source_mode", "idle")
            self._send_json(200, {"ok": True, "service": "neptune-vision", "enabled": enabled, "source_mode": source_mode})
            return

        if self.path == "/status":
            now = time.time()
            with state_lock:
                lockout_rem = max(0, int(round(runtime_state["lockout_until"] - now)))
                payload = {
                    "config": dict(config),
                    "status": runtime_state["status"],
                    "current_fingers": runtime_state["current_fingers"],
                    "palm_scale": runtime_state["palm_scale"],
                    "finger_mask": runtime_state["finger_mask"],
                    "hand_detected": runtime_state["hand_detected"],
                    "entered_count": len(runtime_state["entered"]),
                    "entered_mask": "*" * len(runtime_state["entered"]) + "-" * max(0, len(config["passcode"]) - len(runtime_state["entered"])),
                    "hold_progress": runtime_state["hold_progress"],
                    "needs_reset": runtime_state["needs_reset"],
                    "last_transcript": runtime_state["last_transcript"],
                    "failed_attempts": runtime_state["failed_attempts"],
                    "lockout_remaining": lockout_rem,
                    "pin_remaining": max(0, int(round(runtime_state["pin_deadline"] - now))) if runtime_state["status"] == "collecting" else 0,
                    "last_unlock": runtime_state["last_unlock"],
                    "last_error": runtime_state["last_error"],
                    "camera_ok": runtime_state["camera_ok"],
                    "source_mode": runtime_state["source_mode"],
                    "frames_processed": runtime_state["frames_processed"],
                    "fps": runtime_state["fps"],
                }
            self._send_json(200, payload)
            return

        if self.path.startswith("/events/"):
            fname = os.path.basename(self.path.split("?", 1)[0])
            if not SAFE_EVENT_FILE_RE.match(fname):
                self._send_json(400, {"error": "Invalid snapshot filename"})
                return
            fpath = os.path.join(EVENTS_DIR, fname)
            if not os.path.exists(fpath):
                self._send_json(404, {"error": "Snapshot not found"})
                return
            with open(fpath, "rb") as f:
                data = f.read()
            self.send_response(200)
            self.send_header("Content-Type", "image/jpeg")
            self.send_header("Cache-Control", "public, max-age=3600")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return

        if self.path.startswith("/stream.mjpg"):
            self.send_response(200)
            self.send_header("Content-Type", "multipart/x-mixed-replace; boundary=frame")
            self.send_header("Cache-Control", "no-store, no-cache, must-revalidate")
            self.send_header("Pragma", "no-cache")
            self.end_headers()

            with state_lock:
                active_stream_clients += 1
            last_seq = -1
            try:
                while True:
                    with frame_cond:
                        if runtime_state["frame_seq"] == last_seq:
                            frame_cond.wait(timeout=1.5)
                        jpeg = runtime_state["latest_jpeg"]
                        seq = runtime_state["frame_seq"]
                    if not jpeg or seq == last_seq:
                        continue
                    last_seq = seq
                    header = (
                        b"--frame\r\n"
                        b"Content-Type: image/jpeg\r\n"
                        + f"Content-Length: {len(jpeg)}\r\n\r\n".encode("ascii")
                    )
                    self.wfile.write(header + jpeg + b"\r\n")
                    self.wfile.flush()
            except Exception:
                pass
            finally:
                with state_lock:
                    active_stream_clients = max(0, active_stream_clients - 1)
            return

        if self.path.startswith("/snapshot.jpg"):
            with state_lock:
                jpeg = runtime_state["latest_jpeg"]
            if not jpeg:
                self._send_json(404, {"error": "No camera frame captured yet"})
                return
            self.send_response(200)
            self.send_header("Content-Type", "image/jpeg")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(jpeg)))
            self.end_headers()
            self.wfile.write(jpeg)
            return

        self._send_json(404, {"error": "Not found"})

    def do_POST(self):
        try:
            length = int(self.headers.get("Content-Length", "0") or 0)
        except ValueError:
            self._send_json(400, {"error": "Invalid Content-Length"})
            return
        if length < 0 or length > 1024 * 1024:
            self._send_json(413, {"error": "Payload too large"})
            return
        raw = self.rfile.read(length) if length > 0 else b"{}"
        try:
            body = json.loads(raw.decode("utf-8"))
        except Exception:
            body = {}

        if self.path == "/config":
            with state_lock:
                updated = merge_config(config, body if isinstance(body, dict) else {})
                config.clear()
                config.update(updated)
                persist_config(config)
                runtime_state["entered"] = []
                runtime_state["needs_reset"] = False
                runtime_state["last_digit_committed"] = None
                runtime_state["status"] = "armed" if config["enabled"] else "disabled"
            self._send_json(200, {"success": True, "config": updated})
            return

        if self.path == "/reset":
            with state_lock:
                runtime_state["entered"] = []
                runtime_state["needs_reset"] = False
                runtime_state["last_digit_committed"] = None
                runtime_state["failed_attempts"] = 0
                runtime_state["lockout_until"] = 0.0
                runtime_state["cooldown_until"] = 0.0
                runtime_state["last_transcript"] = ""
                runtime_state["status"] = "armed" if config["enabled"] else "disabled"
            self._send_json(200, {"success": True})
            return

        if self.path == "/beep":
            pattern = body.get("pattern", "wake") if isinstance(body, dict) else "wake"
            play_outdoor_chime_async(pattern, config.get("rtsp_url", ""))
            self._send_json(200, {"success": True, "pattern": pattern})
            return

        self._send_json(404, {"error": "Not found"})

    def do_DELETE(self):
        if self.path == "/events":
            deleted = 0
            try:
                if os.path.isdir(EVENTS_DIR):
                    for fname in os.listdir(EVENTS_DIR):
                        if SAFE_EVENT_FILE_RE.match(fname):
                            try:
                                os.remove(os.path.join(EVENTS_DIR, fname))
                                deleted += 1
                            except Exception:
                                pass
            except Exception:
                pass
            self._send_json(200, {"success": True, "deleted": deleted})
            return

        if self.path.startswith("/events/"):
            fname = os.path.basename(self.path.split("?", 1)[0])
            if not SAFE_EVENT_FILE_RE.match(fname):
                self._send_json(400, {"error": "Invalid snapshot filename"})
                return
            fpath = os.path.join(EVENTS_DIR, fname)
            if os.path.exists(fpath):
                try:
                    os.remove(fpath)
                except Exception:
                    pass
            self._send_json(200, {"success": True})
            return

        self._send_json(404, {"error": "Not found"})


def main():
    load_config()
    t = threading.Thread(target=vision_loop, daemon=True)
    t.start()
    server = ThreadingHTTPServer(("0.0.0.0", VISION_PORT), VisionHandler)
    print(f"[Vision] Neptune MediaPipe 3-Stage Smart Access listening on 0.0.0.0:{VISION_PORT}")
    server.serve_forever()


if __name__ == "__main__":
    main()
