"""Offline prayer-time calculator and background Adhan scheduler.

Uses `adhanpy` for fully offline astronomical calculation and runs an asyncio
1-second loop that fires the active Adhan once per enabled prayer and rolls
over cleanly at local midnight.
"""

from __future__ import annotations

import asyncio
import logging
from datetime import date, datetime, timedelta
from typing import Callable, Optional
from zoneinfo import ZoneInfo

from adhanpy.calculation import CalculationMethod
from adhanpy.PrayerTimes import PrayerTimes

from audio import AudioEngine

logger = logging.getLogger("adhanbox.scheduler")

PRAYER_ORDER: list[tuple[str, str]] = [
    ("fajr", "Fajr"),
    ("dhuhr", "Dhuhr"),
    ("asr", "Asr"),
    ("maghrib", "Maghrib"),
    ("isha", "Isha"),
]

CALCULATION_METHODS: dict[str, CalculationMethod] = {
    "DUBAI": CalculationMethod.DUBAI,
    "MUSLIM_WORLD_LEAGUE": CalculationMethod.MUSLIM_WORLD_LEAGUE,
    "EGYPTIAN": CalculationMethod.EGYPTIAN,
    "KARACHI": CalculationMethod.KARACHI,
    "UMM_AL_QURA": CalculationMethod.UMM_AL_QURA,
    "MOON_SIGHTING_COMMITTEE": CalculationMethod.MOON_SIGHTING_COMMITTEE,
    "NORTH_AMERICA": CalculationMethod.NORTH_AMERICA,
    "KUWAIT": CalculationMethod.KUWAIT,
    "QATAR": CalculationMethod.QATAR,
    "SINGAPORE": CalculationMethod.SINGAPORE,
    "UOIF": CalculationMethod.UOIF,
}

# Fire within 45 seconds of the exact prayer minute so brief loop jitter never skips a prayer
TRIGGER_WINDOW_SECONDS = 45


def format_time_12h(dt: datetime) -> str:
    """Format datetime as zero-padded 12-hour string, e.g. '05:38 AM'."""
    return dt.strftime("%I:%M %p")


class PrayerScheduler:
    """Computes offline prayer schedules and triggers Adhan playback."""

    def __init__(
        self,
        get_config: Callable[[], dict],
        audio_engine: AudioEngine,
    ) -> None:
        self._get_config = get_config
        self._audio = audio_engine
        self._task: Optional[asyncio.Task] = None
        self._running = False

        self._cached_date: Optional[date] = None
        self._cached_signature: Optional[tuple] = None
        self._today_prayers: dict[str, datetime] = {}
        self._tomorrow_fajr: Optional[datetime] = None

        # Set of (YYYY-MM-DD, prayer_key) already triggered so each prayer fires at most once
        self._triggered: set[tuple[str, str]] = set()
        self._last_triggered: Optional[dict] = None

    def _get_timezone(self, cfg: dict) -> ZoneInfo:
        tz_name = cfg.get("timezone") or "Asia/Dubai"
        try:
            return ZoneInfo(tz_name)
        except Exception:
            logger.warning("Invalid timezone '%s', falling back to Asia/Dubai.", tz_name)
            return ZoneInfo("Asia/Dubai")

    def _now(self, cfg: dict) -> datetime:
        return datetime.now(self._get_timezone(cfg))

    def _method_from_config(self, cfg: dict) -> CalculationMethod:
        key = str(cfg.get("calculation_method", "DUBAI")).upper()
        return CALCULATION_METHODS.get(key, CalculationMethod.DUBAI)

    def _calculate_for_date(self, target_date: date, cfg: dict) -> dict[str, datetime]:
        tz = self._get_timezone(cfg)
        coords = (float(cfg["latitude"]), float(cfg["longitude"]))
        method = self._method_from_config(cfg)
        dt = datetime(target_date.year, target_date.month, target_date.day, 12, 0, tzinfo=tz)
        pt = PrayerTimes(coords, dt, method, time_zone=tz)
        return {
            "fajr": pt.fajr,
            "dhuhr": pt.dhuhr,
            "asr": pt.asr,
            "maghrib": pt.maghrib,
            "isha": pt.isha,
        }

    def refresh_if_needed(self, force: bool = False) -> None:
        """Ensure cached prayer times match today's local date and active config."""
        cfg = self._get_config()
        now = self._now(cfg)
        today = now.date()
        sig = (
            float(cfg["latitude"]),
            float(cfg["longitude"]),
            str(cfg.get("calculation_method", "DUBAI")).upper(),
            str(cfg.get("timezone", "Asia/Dubai")),
        )

        if force or self._cached_date != today or self._cached_signature != sig:
            if self._cached_date is not None and self._cached_date != today:
                # Midnight rollover: prune previous days' trigger records
                today_iso = today.isoformat()
                self._triggered = {
                    entry for entry in self._triggered if entry[0] == today_iso
                }
                logger.info("Midnight rollover detected — refreshed prayer times for %s.", today_iso)

            self._today_prayers = self._calculate_for_date(today, cfg)
            tomorrow = today + timedelta(days=1)
            self._tomorrow_fajr = self._calculate_for_date(tomorrow, cfg)["fajr"]
            self._cached_date = today
            self._cached_signature = sig

    def get_schedule_snapshot(self) -> dict:
        """Return today's 5 prayers, next prayer countdown, and local clock info."""
        self.refresh_if_needed()
        cfg = self._get_config()
        now = self._now(cfg)
        today_iso = now.date().isoformat()
        enabled_map: dict = cfg.get("enabled_prayers", {})

        next_key: Optional[str] = None
        next_label: Optional[str] = None
        next_dt: Optional[datetime] = None
        is_tomorrow = False

        for key, label in PRAYER_ORDER:
            prayer_dt = self._today_prayers[key]
            if prayer_dt > now:
                next_key = key
                next_label = label
                next_dt = prayer_dt
                break

        if next_dt is None and self._tomorrow_fajr is not None:
            next_key = "fajr"
            next_label = "Fajr"
            next_dt = self._tomorrow_fajr
            is_tomorrow = True

        prayers_list = []
        for key, label in PRAYER_ORDER:
            prayer_dt = self._today_prayers[key]
            prayers_list.append(
                {
                    "key": key,
                    "name": label,
                    "time_12h": format_time_12h(prayer_dt),
                    "time_24h": prayer_dt.strftime("%H:%M"),
                    "iso_time": prayer_dt.isoformat(),
                    "enabled": bool(enabled_map.get(key, True)),
                    "is_next": (key == next_key),
                    "is_next_tomorrow": bool(is_tomorrow and key == "fajr"),
                    "is_passed": prayer_dt <= now,
                    "triggered_today": (today_iso, key) in self._triggered,
                }
            )

        seconds_remaining = 0
        if next_dt is not None:
            seconds_remaining = max(0, int((next_dt - now).total_seconds()))

        return {
            "server_time_iso": now.isoformat(),
            "server_time_12h": now.strftime("%I:%M:%S %p"),
            "server_time_24h": now.strftime("%H:%M:%S"),
            "date_display": now.strftime("%a, %d %b %Y"),
            "timezone": str(self._get_timezone(cfg)),
            "prayers": prayers_list,
            "next_prayer": {
                "key": next_key,
                "name": next_label,
                "time_12h": format_time_12h(next_dt) if next_dt else "--:--",
                "iso_time": next_dt.isoformat() if next_dt else None,
                "seconds_remaining": seconds_remaining,
                "is_tomorrow": is_tomorrow,
            },
            "last_triggered": self._last_triggered,
        }

    async def _tick(self) -> None:
        self.refresh_if_needed()
        cfg = self._get_config()
        now = self._now(cfg)
        today_iso = now.date().isoformat()
        enabled_map: dict = cfg.get("enabled_prayers", {})
        active_adhan: Optional[str] = cfg.get("active_adhan")

        for key, label in PRAYER_ORDER:
            prayer_dt = self._today_prayers.get(key)
            if prayer_dt is None:
                continue
            delta = (now - prayer_dt).total_seconds()
            trigger_id = (today_iso, key)
            if 0 <= delta < TRIGGER_WINDOW_SECONDS and trigger_id not in self._triggered:
                self._triggered.add(trigger_id)
                if not enabled_map.get(key, True):
                    logger.info("Prayer %s reached, but audio is disabled in config.", label)
                    continue
                if not active_adhan:
                    logger.warning("Prayer %s reached, but no active Adhan audio file is set.", label)
                    continue
                try:
                    self._audio.play(active_adhan)
                    self._last_triggered = {
                        "prayer": label,
                        "key": key,
                        "track": active_adhan,
                        "triggered_at": now.isoformat(),
                    }
                    logger.info("Triggered Adhan for %s using '%s'.", label, active_adhan)
                except Exception as exc:
                    logger.error("Failed to play Adhan for %s: %s", label, exc)

    async def _loop(self) -> None:
        logger.info("Background prayer scheduler started (1s interval).")
        while self._running:
            try:
                await self._tick()
            except Exception as exc:
                logger.exception("Scheduler loop error: %s", exc)
            await asyncio.sleep(1)

    def start(self) -> None:
        if self._task is None or self._task.done():
            self._running = True
            self._task = asyncio.create_task(self._loop(), name="adhanbox-scheduler")

    async def stop(self) -> None:
        self._running = False
        if self._task is not None and not self._task.done():
            self._task.cancel()
            try:
                await self._task
            except asyncio.CancelledError:
                pass
        self._task = None
        logger.info("Background prayer scheduler stopped.")
