"""Cross-platform Audio Engine for AdhanBox.

- Linux (Raspberry Pi): Uses `mpv` (preferred) or `mpg123` for MP3/WAV playback
  and `amixer` for hardware ALSA volume control.
- Windows (Local testing): Uses `pygame.mixer` if installed, otherwise falls
  back to Windows' built-in `winmm.dll` MCI interface which supports real-time
  MP3/WAV playback, stop, status checks, and volume control with zero external
  dependencies.
"""

from __future__ import annotations

import ctypes
import logging
import platform
import queue
import re
import shutil
import subprocess
import threading
from pathlib import Path
from typing import Optional

logger = logging.getLogger("adhanbox.audio")

ALLOWED_EXTENSIONS = {".mp3", ".wav"}


def sanitize_filename(filename: str) -> str:
    """Sanitize an uploaded filename to prevent path traversal."""
    name = Path(filename).name
    name = re.sub(r"[^A-Za-z0-9._ -]", "_", name).strip()
    if not name or name.startswith("."):
        name = f"adhan{Path(filename).suffix.lower() or '.mp3'}"
    return name


class _WindowsMCIPlayer:
    """Zero-dependency native Windows audio player using winmm.dll MCI.

    All MCI calls run on a dedicated daemon thread because Windows MCI aliases
    have strict per-thread affinity.
    """

    ALIAS = "adhanbox_track"

    def __init__(self) -> None:
        self._winmm = ctypes.windll.winmm
        self._lock = threading.Lock()
        self._volume: int = 75
        self._current_file: Optional[str] = None
        self._is_open: bool = False
        self._cmd_queue: queue.Queue = queue.Queue()
        self._thread = threading.Thread(
            target=self._worker_loop, name="adhanbox-winmm", daemon=True
        )
        self._thread.start()

    def _worker_loop(self) -> None:
        while True:
            command, result_box, done_evt = self._cmd_queue.get()
            try:
                buf = ctypes.create_unicode_buffer(256)
                err = self._winmm.mciSendStringW(command, buf, len(buf) - 1, None)
                result_box.append((int(err), buf.value))
            except Exception as exc:
                result_box.append((-1, str(exc)))
            finally:
                done_evt.set()

    def _mci(self, command: str) -> tuple[int, str]:
        result_box: list[tuple[int, str]] = []
        done_evt = threading.Event()
        self._cmd_queue.put((command, result_box, done_evt))
        done_evt.wait(timeout=5.0)
        return result_box[0] if result_box else (-1, "MCI timeout")

    def _mci_error_text(self, err_code: int) -> str:
        buf = ctypes.create_unicode_buffer(256)
        self._winmm.mciGetErrorStringW(err_code, buf, len(buf) - 1)
        return buf.value or f"MCI error {err_code}"

    def play(self, file_path: Path, volume: int) -> None:
        with self._lock:
            self._stop_unlocked()
            resolved = str(file_path.resolve())
            ext = file_path.suffix.lower()
            mci_type = "mpegvideo" if ext == ".mp3" else "waveaudio"
            err, _ = self._mci(f'open "{resolved}" type {mci_type} alias {self.ALIAS}')
            if err != 0:
                # Fallback: let MCI auto-detect the media type
                err, _ = self._mci(f'open "{resolved}" alias {self.ALIAS}')
                if err != 0:
                    raise RuntimeError(f"Windows MCI open failed: {self._mci_error_text(err)}")
            self._is_open = True
            self._volume = max(0, min(100, int(volume)))
            # Volume range in MCI is 0..1000
            self._mci(f"setaudio {self.ALIAS} volume to {self._volume * 10}")
            err, _ = self._mci(f"play {self.ALIAS}")
            if err != 0:
                self._stop_unlocked()
                raise RuntimeError(f"Windows MCI play failed: {self._mci_error_text(err)}")
            self._current_file = file_path.name

    def _stop_unlocked(self) -> None:
        if self._is_open:
            self._mci(f"stop {self.ALIAS}")
            self._mci(f"close {self.ALIAS}")
            self._is_open = False
        self._current_file = None

    def stop(self) -> None:
        with self._lock:
            self._stop_unlocked()

    def set_volume(self, volume: int) -> int:
        with self._lock:
            self._volume = max(0, min(100, int(volume)))
            if self._is_open:
                self._mci(f"setaudio {self.ALIAS} volume to {self._volume * 10}")
            return self._volume

    def get_volume(self) -> int:
        with self._lock:
            return self._volume

    def is_playing(self) -> bool:
        with self._lock:
            if not self._is_open:
                return False
            err, mode = self._mci(f"status {self.ALIAS} mode")
            if err != 0 or mode.strip().lower() != "playing":
                self._stop_unlocked()
                return False
            return True

    @property
    def current_file(self) -> Optional[str]:
        if not self.is_playing():
            return None
        return self._current_file


class _PygamePlayer:
    """Optional pygame.mixer playback backend on Windows/Desktop."""

    def __init__(self) -> None:
        import pygame  # type: ignore

        self._pygame = pygame
        self._pygame.mixer.init()
        self._lock = threading.Lock()
        self._volume: int = 75
        self._current_file: Optional[str] = None

    def play(self, file_path: Path, volume: int) -> None:
        with self._lock:
            self._pygame.mixer.music.stop()
            self._pygame.mixer.music.load(str(file_path.resolve()))
            self._volume = max(0, min(100, int(volume)))
            self._pygame.mixer.music.set_volume(self._volume / 100.0)
            self._pygame.mixer.music.play()
            self._current_file = file_path.name

    def stop(self) -> None:
        with self._lock:
            self._pygame.mixer.music.stop()
            self._current_file = None

    def set_volume(self, volume: int) -> int:
        with self._lock:
            self._volume = max(0, min(100, int(volume)))
            self._pygame.mixer.music.set_volume(self._volume / 100.0)
            return self._volume

    def get_volume(self) -> int:
        with self._lock:
            return self._volume

    def is_playing(self) -> bool:
        with self._lock:
            playing = bool(self._pygame.mixer.music.get_busy())
            if not playing:
                self._current_file = None
            return playing

    @property
    def current_file(self) -> Optional[str]:
        if not self.is_playing():
            return None
        return self._current_file


class AudioEngine:
    """Unified audio engine abstracting Linux (Raspberry Pi) and Windows."""

    def __init__(self, audio_dir: Path, initial_volume: int = 75) -> None:
        self.audio_dir = audio_dir
        self.audio_dir.mkdir(parents=True, exist_ok=True)
        self.system = platform.system()
        self._lock = threading.Lock()
        self._volume = max(0, min(100, int(initial_volume)))
        self._current_track: Optional[str] = None

        # Linux subprocess state
        self._process: Optional[subprocess.Popen] = None
        self._linux_player: Optional[str] = None
        self._alsa_control: Optional[str] = None

        # Windows player instance
        self._win_player: Optional[object] = None
        self.backend_name: str = "unknown"

        if self.system == "Windows":
            self._init_windows()
        else:
            self._init_linux()

    def _init_windows(self) -> None:
        try:
            self._win_player = _PygamePlayer()
            self._win_player.set_volume(self._volume)  # type: ignore[attr-defined]
            self.backend_name = "windows-pygame"
            logger.info("Audio engine initialized with pygame.mixer on Windows.")
        except Exception:
            self._win_player = _WindowsMCIPlayer()
            self._win_player.set_volume(self._volume)  # type: ignore[attr-defined]
            self.backend_name = "windows-mci"
            logger.info("Audio engine initialized with native Windows MCI (winmm).")

    def _init_linux(self) -> None:
        if shutil.which("mpv"):
            self._linux_player = "mpv"
        elif shutil.which("mpg123"):
            self._linux_player = "mpg123"
        elif shutil.which("aplay"):
            self._linux_player = "aplay"
        else:
            self._linux_player = None

        self._alsa_control = self._detect_alsa_control()
        self.backend_name = f"linux-{self._linux_player or 'none'}"
        if self._alsa_control:
            # Read hardware volume or apply saved initial volume
            hw_vol = self._amixer_get_volume()
            if hw_vol is not None:
                self._volume = hw_vol
            else:
                self._amixer_set_volume(self._volume)
        logger.info(
            "Audio engine initialized on Linux (player=%s, alsa_control=%s).",
            self._linux_player,
            self._alsa_control,
        )

    def _detect_alsa_control(self) -> Optional[str]:
        if not shutil.which("amixer"):
            return None
        candidates = ["Master", "PCM", "Headphone", "Speaker", "Digital"]
        try:
            out = subprocess.check_output(
                ["amixer", "scontrols"], stderr=subprocess.DEVNULL, text=True, timeout=3
            )
            available = re.findall(r"Simple mixer control '([^']+)'", out)
            for candidate in candidates:
                if candidate in available:
                    return candidate
            if available:
                return available[0]
        except Exception as exc:
            logger.warning("Could not detect ALSA mixer control: %s", exc)
        return None

    def _amixer_get_volume(self) -> Optional[int]:
        if not self._alsa_control:
            return None
        try:
            out = subprocess.check_output(
                ["amixer", "sget", self._alsa_control],
                stderr=subprocess.DEVNULL,
                text=True,
                timeout=3,
            )
            match = re.search(r"\[(\d{1,3})%\]", out)
            if match:
                return max(0, min(100, int(match.group(1))))
        except Exception as exc:
            logger.warning("amixer sget failed: %s", exc)
        return None

    def _amixer_set_volume(self, volume: int) -> None:
        if not self._alsa_control:
            return
        try:
            subprocess.run(
                ["amixer", "sset", self._alsa_control, f"{volume}%"],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=3,
                check=False,
            )
        except Exception as exc:
            logger.warning("amixer sset failed: %s", exc)

    def resolve_audio_file(self, filename: str) -> Path:
        """Resolve an audio filename strictly within audio_dir."""
        safe = Path(filename).name
        target = (self.audio_dir / safe).resolve()
        audio_root = self.audio_dir.resolve()
        if target.parent != audio_root:
            raise ValueError("Invalid audio filename")
        if target.suffix.lower() not in ALLOWED_EXTENSIONS:
            raise ValueError("Unsupported audio format")
        if not target.is_file():
            raise FileNotFoundError(f"Audio file not found: {safe}")
        return target

    def list_files(self) -> list[dict]:
        """Return metadata for all valid audio files in audio_dir."""
        files: list[dict] = []
        if not self.audio_dir.exists():
            return files
        for path in sorted(self.audio_dir.iterdir(), key=lambda p: p.name.lower()):
            if path.is_file() and path.suffix.lower() in ALLOWED_EXTENSIONS:
                stat = path.stat()
                files.append(
                    {
                        "filename": path.name,
                        "size_bytes": stat.st_size,
                        "ext": path.suffix.lower().lstrip("."),
                    }
                )
        return files

    def play(self, filename: str) -> dict:
        """Play the specified audio file from audio_dir."""
        file_path = self.resolve_audio_file(filename)
        with self._lock:
            if self.system == "Windows" and self._win_player is not None:
                self._win_player.play(file_path, self._volume)  # type: ignore[attr-defined]
                self._current_track = file_path.name
            else:
                self._stop_linux_unlocked()
                cmd = self._build_linux_command(file_path)
                self._process = subprocess.Popen(
                    cmd,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                )
                self._current_track = file_path.name
        logger.info("Started playback: %s (backend=%s)", file_path.name, self.backend_name)
        return self.get_state()

    def _build_linux_command(self, file_path: Path) -> list[str]:
        if self._linux_player == "mpv":
            # If ALSA is unavailable, let mpv scale software volume directly.
            mpv_vol = "100" if self._alsa_control else str(self._volume)
            return [
                "mpv",
                "--no-video",
                "--really-quiet",
                f"--volume={mpv_vol}",
                str(file_path),
            ]
        if self._linux_player == "mpg123":
            if file_path.suffix.lower() == ".wav" and shutil.which("aplay"):
                return ["aplay", "-q", str(file_path)]
            return ["mpg123", "-q", str(file_path)]
        if self._linux_player == "aplay":
            return ["aplay", "-q", str(file_path)]
        raise RuntimeError(
            "No Linux audio player found. Install 'mpv' or 'mpg123' (run setup_pi.sh)."
        )

    def _stop_linux_unlocked(self) -> None:
        if self._process is not None:
            if self._process.poll() is None:
                self._process.terminate()
                try:
                    self._process.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    self._process.kill()
            self._process = None
        self._current_track = None

    def stop(self) -> dict:
        """Stop any currently playing audio."""
        with self._lock:
            if self.system == "Windows" and self._win_player is not None:
                self._win_player.stop()  # type: ignore[attr-defined]
                self._current_track = None
            else:
                self._stop_linux_unlocked()
        logger.info("Stopped playback.")
        return self.get_state()

    def set_volume(self, volume: int) -> int:
        """Set playback/system volume (0-100)."""
        clamped = max(0, min(100, int(volume)))
        with self._lock:
            self._volume = clamped
            if self.system == "Windows" and self._win_player is not None:
                self._win_player.set_volume(clamped)  # type: ignore[attr-defined]
            else:
                self._amixer_set_volume(clamped)
        return self._volume

    def get_volume(self) -> int:
        with self._lock:
            if self.system != "Windows" and self._alsa_control:
                hw_vol = self._amixer_get_volume()
                if hw_vol is not None:
                    self._volume = hw_vol
            return self._volume

    def is_playing(self) -> bool:
        with self._lock:
            if self.system == "Windows" and self._win_player is not None:
                playing = bool(self._win_player.is_playing())  # type: ignore[attr-defined]
                if not playing:
                    self._current_track = None
                return playing
            if self._process is not None:
                if self._process.poll() is None:
                    return True
                self._process = None
                self._current_track = None
            return False

    def get_state(self) -> dict:
        playing = self.is_playing()
        return {
            "is_playing": playing,
            "current_track": self._current_track if playing else None,
            "volume": self.get_volume(),
            "platform": self.system,
            "backend": self.backend_name,
        }
