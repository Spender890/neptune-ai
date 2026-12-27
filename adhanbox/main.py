"""AdhanBox — Offline-First Local Adhan Player & Prayer Scheduler.

Run locally:
    uvicorn main:app --host 0.0.0.0 --port 8000
"""

from __future__ import annotations

import json
import logging
import math
import struct
import threading
import wave
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Optional
from zoneinfo import ZoneInfo

from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel, Field

from audio import ALLOWED_EXTENSIONS, AudioEngine, sanitize_filename
from scheduler import CALCULATION_METHODS, PRAYER_ORDER, PrayerScheduler

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger("adhanbox.main")

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"
AUDIO_DIR = BASE_DIR / "audio"
CONFIG_PATH = BASE_DIR / "config.json"

DEFAULT_CONFIG: dict = {
    "location_name": "Sharjah, UAE",
    "latitude": 25.3463,
    "longitude": 55.4209,
    "timezone": "Asia/Dubai",
    "calculation_method": "DUBAI",
    "enabled_prayers": {
        "fajr": True,
        "dhuhr": True,
        "asr": True,
        "maghrib": True,
        "isha": True,
    },
    "active_adhan": None,
    "volume": 75,
}

VALID_PRAYER_KEYS = {k for k, _ in PRAYER_ORDER}
MAX_UPLOAD_BYTES = 50 * 1024 * 1024  # 50 MB


def ensure_sample_audio() -> Optional[str]:
    """Generate a gentle harmonic test chime WAV if ./audio/ is empty."""
    AUDIO_DIR.mkdir(parents=True, exist_ok=True)
    existing = [
        p
        for p in AUDIO_DIR.iterdir()
        if p.is_file() and p.suffix.lower() in ALLOWED_EXTENSIONS
    ]
    if existing:
        return sorted(existing, key=lambda p: p.name.lower())[0].name

    sample_path = AUDIO_DIR / "adhan_test_chime.wav"
    sample_rate = 22050
    notes = [
        (392.00, 0.55),  # G4
        (440.00, 0.55),  # A4
        (523.25, 0.70),  # C5
        (659.25, 1.20),  # E5
    ]
    frames = bytearray()
    for freq, dur in notes:
        n_samples = int(sample_rate * dur)
        for i in range(n_samples):
            t = i / sample_rate
            attack = min(1.0, t / 0.03)
            decay = math.exp(-3.2 * (t / dur))
            env = attack * decay
            # Soft warm harmonic blend (fundamental + 2nd harmonic)
            val = (
                0.70 * math.sin(2 * math.pi * freq * t)
                + 0.22 * math.sin(2 * math.pi * (freq * 2) * t)
                + 0.08 * math.sin(2 * math.pi * (freq * 3) * t)
            ) * env * 0.55
            sample_int = max(-32767, min(32767, int(val * 32767)))
            frames.extend(struct.pack("<h", sample_int))

    with wave.open(str(sample_path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(bytes(frames))

    logger.info("Created default sample audio file: %s", sample_path.name)
    return sample_path.name


class ConfigStore:
    """Thread-safe JSON persistence for config.json."""

    def __init__(self, path: Path) -> None:
        self.path = path
        self._lock = threading.Lock()
        self._data = self._load()

    def _load(self) -> dict:
        cfg = json.loads(json.dumps(DEFAULT_CONFIG))
        if self.path.is_file():
            try:
                loaded = json.loads(self.path.read_text(encoding="utf-8"))
                if isinstance(loaded, dict):
                    cfg.update({k: v for k, v in loaded.items() if k != "enabled_prayers"})
                    if isinstance(loaded.get("enabled_prayers"), dict):
                        for key in VALID_PRAYER_KEYS:
                            if key in loaded["enabled_prayers"]:
                                cfg["enabled_prayers"][key] = bool(loaded["enabled_prayers"][key])
            except Exception as exc:
                logger.warning("Failed to parse config.json, using defaults: %s", exc)

        # Ensure an active adhan is set if files exist
        available = [
            p.name
            for p in sorted(AUDIO_DIR.iterdir(), key=lambda p: p.name.lower())
            if p.is_file() and p.suffix.lower() in ALLOWED_EXTENSIONS
        ] if AUDIO_DIR.exists() else []

        if cfg.get("active_adhan") not in available:
            cfg["active_adhan"] = available[0] if available else None

        self._write_unlocked(cfg)
        return cfg

    def _write_unlocked(self, cfg: dict) -> None:
        tmp = self.path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(cfg, indent=2), encoding="utf-8")
        tmp.replace(self.path)

    def get(self) -> dict:
        with self._lock:
            return json.loads(json.dumps(self._data))

    def update(self, **changes) -> dict:
        with self._lock:
            for key, value in changes.items():
                self._data[key] = value
            self._write_unlocked(self._data)
            return json.loads(json.dumps(self._data))

    def set_prayer_enabled(self, prayer_key: str, enabled: Optional[bool] = None) -> dict:
        with self._lock:
            current = bool(self._data["enabled_prayers"].get(prayer_key, True))
            new_val = (not current) if enabled is None else bool(enabled)
            self._data["enabled_prayers"][prayer_key] = new_val
            self._write_unlocked(self._data)
            return json.loads(json.dumps(self._data))


# Initialize storage, sample audio, audio engine, and scheduler
ensure_sample_audio()
config_store = ConfigStore(CONFIG_PATH)
audio_engine = AudioEngine(AUDIO_DIR, initial_volume=config_store.get().get("volume", 75))
scheduler = PrayerScheduler(get_config=config_store.get, audio_engine=audio_engine)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    scheduler.refresh_if_needed(force=True)
    scheduler.start()
    yield
    await scheduler.stop()
    audio_engine.stop()


app = FastAPI(title="AdhanBox", version="1.0.0", lifespan=lifespan)


# --- Pydantic Request Schemas ---

class VolumeRequest(BaseModel):
    volume: int = Field(..., ge=0, le=100)


class FileActionRequest(BaseModel):
    filename: str = Field(..., min_length=1, max_length=255)


class PrayerToggleRequest(BaseModel):
    enabled: Optional[bool] = None


class ConfigUpdateRequest(BaseModel):
    location_name: Optional[str] = Field(default=None, min_length=1, max_length=80)
    latitude: Optional[float] = Field(default=None, ge=-90.0, le=90.0)
    longitude: Optional[float] = Field(default=None, ge=-180.0, le=180.0)
    timezone: Optional[str] = Field(default=None, min_length=1, max_length=64)
    calculation_method: Optional[str] = Field(default=None, min_length=1, max_length=40)


# --- Frontend & PWA Routes ---

@app.get("/", include_in_schema=False)
async def serve_index():
    index_path = STATIC_DIR / "index.html"
    if not index_path.is_file():
        raise HTTPException(status_code=500, detail="Frontend index.html missing")
    return FileResponse(index_path, media_type="text/html")


@app.get("/manifest.json", include_in_schema=False)
async def serve_manifest():
    return JSONResponse(
        {
            "name": "AdhanBox",
            "short_name": "AdhanBox",
            "description": "Offline-first local Adhan player and prayer time scheduler",
            "start_url": "/",
            "display": "standalone",
            "background_color": "#0E1014",
            "theme_color": "#0E1014",
        }
    )


# --- API Endpoints ---

def _build_full_status() -> dict:
    cfg = config_store.get()
    audio_files = audio_engine.list_files()
    active_adhan = cfg.get("active_adhan")
    for f in audio_files:
        f["is_active"] = f["filename"] == active_adhan

    return {
        "online": True,
        "config": cfg,
        "schedule": scheduler.get_schedule_snapshot(),
        "audio": audio_engine.get_state(),
        "files": audio_files,
        "calculation_methods": list(CALCULATION_METHODS.keys()),
    }


@app.get("/api/status")
async def get_status():
    return _build_full_status()


@app.post("/api/prayers/{prayer_key}/toggle")
async def toggle_prayer(prayer_key: str, body: Optional[PrayerToggleRequest] = None):
    key = prayer_key.strip().lower()
    if key not in VALID_PRAYER_KEYS:
        raise HTTPException(status_code=400, detail=f"Invalid prayer '{prayer_key}'")
    desired = body.enabled if body is not None else None
    config_store.set_prayer_enabled(key, desired)
    return _build_full_status()


@app.post("/api/config")
async def update_config(body: ConfigUpdateRequest):
    updates: dict = {}
    if body.location_name is not None:
        updates["location_name"] = body.location_name.strip()
    if body.latitude is not None:
        updates["latitude"] = round(float(body.latitude), 6)
    if body.longitude is not None:
        updates["longitude"] = round(float(body.longitude), 6)
    if body.timezone is not None:
        tz_str = body.timezone.strip()
        try:
            ZoneInfo(tz_str)
        except Exception:
            raise HTTPException(status_code=400, detail=f"Unknown timezone '{tz_str}'")
        updates["timezone"] = tz_str
    if body.calculation_method is not None:
        method = body.calculation_method.strip().upper()
        if method not in CALCULATION_METHODS:
            raise HTTPException(status_code=400, detail=f"Unsupported method '{method}'")
        updates["calculation_method"] = method

    if updates:
        config_store.update(**updates)
        scheduler.refresh_if_needed(force=True)
    return _build_full_status()


@app.post("/api/audio/volume")
async def set_volume(body: VolumeRequest):
    actual = audio_engine.set_volume(body.volume)
    config_store.update(volume=actual)
    return {"volume": actual, "audio": audio_engine.get_state()}


@app.post("/api/audio/test")
async def test_adhan():
    cfg = config_store.get()
    active = cfg.get("active_adhan")
    if not active:
        raise HTTPException(
            status_code=400,
            detail="No active Adhan file selected. Upload an MP3 or WAV file first.",
        )
    try:
        state = audio_engine.play(active)
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail=f"Active Adhan file '{active}' not found.")
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc))
    return {"audio": state}


@app.post("/api/audio/play")
async def play_file(body: FileActionRequest):
    try:
        state = audio_engine.play(body.filename)
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="Audio file not found")
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc))
    return {"audio": state}


@app.post("/api/audio/stop")
async def stop_audio():
    state = audio_engine.stop()
    return {"audio": state}


@app.get("/api/audio/files")
async def list_audio_files():
    cfg = config_store.get()
    active = cfg.get("active_adhan")
    files = audio_engine.list_files()
    for f in files:
        f["is_active"] = f["filename"] == active
    return {"files": files, "active_adhan": active}


@app.post("/api/audio/active")
async def set_active_adhan(body: FileActionRequest):
    try:
        resolved = audio_engine.resolve_audio_file(body.filename)
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="Audio file not found")
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    config_store.update(active_adhan=resolved.name)
    return _build_full_status()


@app.post("/api/audio/upload")
async def upload_audio(file: UploadFile = File(...)):
    if not file.filename:
        raise HTTPException(status_code=400, detail="Missing filename")

    safe_name = sanitize_filename(file.filename)
    ext = Path(safe_name).suffix.lower()
    if ext not in ALLOWED_EXTENSIONS:
        raise HTTPException(
            status_code=400,
            detail="Only .mp3 and .wav audio files are supported.",
        )

    data = await file.read()
    if not data:
        raise HTTPException(status_code=400, detail="Uploaded file is empty.")
    if len(data) > MAX_UPLOAD_BYTES:
        raise HTTPException(status_code=413, detail="File exceeds 50 MB limit.")

    AUDIO_DIR.mkdir(parents=True, exist_ok=True)
    target = (AUDIO_DIR / safe_name).resolve()
    if target.parent != AUDIO_DIR.resolve():
        raise HTTPException(status_code=400, detail="Invalid filename.")

    target.write_bytes(data)
    logger.info("Uploaded audio file: %s (%d bytes)", safe_name, len(data))

    cfg = config_store.get()
    if not cfg.get("active_adhan"):
        config_store.update(active_adhan=safe_name)

    return _build_full_status()


@app.delete("/api/audio/{filename}")
async def delete_audio(filename: str):
    try:
        target = audio_engine.resolve_audio_file(filename)
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="Audio file not found")
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))

    state = audio_engine.get_state()
    if state.get("is_playing") and state.get("current_track") == target.name:
        audio_engine.stop()

    target.unlink()
    logger.info("Deleted audio file: %s", target.name)

    cfg = config_store.get()
    if cfg.get("active_adhan") == target.name:
        remaining = audio_engine.list_files()
        next_active = remaining[0]["filename"] if remaining else None
        config_store.update(active_adhan=next_active)

    return _build_full_status()


if __name__ == "__main__":
    import uvicorn

    uvicorn.run("main:app", host="0.0.0.0", port=8000, reload=False)
