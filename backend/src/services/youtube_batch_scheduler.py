"""Timezone-aware batch schedule slot calculator for Clips-Cast-YT."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import date, datetime, time, timedelta, timezone
from typing import Iterable, List, Optional, Tuple
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

DEFAULT_TIMEZONE = "Asia/Kolkata"
VALID_SCHEDULING_MODES = frozenset({"daily_window", "continuous"})


@dataclass(frozen=True)
class ChannelScheduleConfig:
    timezone: str = DEFAULT_TIMEZONE
    scheduling_mode: str = "daily_window"
    start_at: Optional[datetime] = None
    interval_minutes: int = 120
    window_start: str = "08:00"
    window_end: str = "22:00"
    max_uploads_per_day: Optional[int] = None


def parse_timezone(tz_name: Optional[str]) -> ZoneInfo:
    name = (tz_name or DEFAULT_TIMEZONE).strip() or DEFAULT_TIMEZONE
    try:
        return ZoneInfo(name)
    except ZoneInfoNotFoundError as exc:
        raise ValueError(f"Unknown timezone '{name}'. Use an IANA timezone such as Asia/Kolkata.") from exc


def parse_hhmm(value: str, field_name: str = "time") -> time:
    raw = (value or "").strip()
    parts = raw.split(":")
    if len(parts) != 2:
        raise ValueError(f"Invalid {field_name} '{value}'. Expected HH:MM.")
    try:
        hour = int(parts[0])
        minute = int(parts[1])
    except ValueError as exc:
        raise ValueError(f"Invalid {field_name} '{value}'. Expected HH:MM.") from exc
    if not (0 <= hour <= 23 and 0 <= minute <= 59):
        raise ValueError(f"Invalid {field_name} '{value}'. Hours 0-23, minutes 0-59.")
    return time(hour=hour, minute=minute)


def parse_schedule_datetime(value: str | datetime, tz_name: str = DEFAULT_TIMEZONE) -> datetime:
    """Parse an ISO-8601 datetime, attaching ``tz_name`` if naive, and return UTC."""
    tz = parse_timezone(tz_name)
    if isinstance(value, datetime):
        dt = value
    else:
        raw = (value or "").strip()
        if not raw:
            raise ValueError("Schedule start time is required.")
        normalized = raw[:-1] + "+00:00" if raw.endswith("Z") else raw
        try:
            dt = datetime.fromisoformat(normalized)
        except ValueError as exc:
            raise ValueError(f"Invalid ISO-8601 datetime '{value}'.") from exc
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=tz)
    return dt.astimezone(timezone.utc)


def _local_wall_to_utc(local_date: date, wall_time: time, tz: ZoneInfo) -> datetime:
    return datetime(
        local_date.year,
        local_date.month,
        local_date.day,
        wall_time.hour,
        wall_time.minute,
        0,
        tzinfo=tz,
    ).astimezone(timezone.utc)


def compute_schedule_slots(
    count: int,
    config: ChannelScheduleConfig,
    *,
    now: Optional[datetime] = None,
    existing_scheduled_utc: Optional[Iterable[datetime]] = None,
    collision_window_minutes: int = 5,
) -> List[Tuple[datetime, datetime]]:
    """Return ``count`` ``(utc_dt, local_dt)`` slots for a channel schedule.

    - Mode A (``daily_window``): slots fall within ``[window_start, window_end]``
      in ``config.timezone`` (inclusive of both endpoints); remaining items
      continue at ``window_start`` on subsequent days.
    - Mode B (``continuous``): slots step strictly by ``interval_minutes``
      across 24 hours (including overnight), optionally capped per local day
      if ``max_uploads_per_day`` is set.
    """
    if count <= 0:
        return []

    tz = parse_timezone(config.timezone)
    mode = (config.scheduling_mode or "daily_window").strip().lower()
    if mode not in VALID_SCHEDULING_MODES:
        raise ValueError("scheduling_mode must be 'daily_window' or 'continuous'.")

    interval_minutes = int(config.interval_minutes)
    if interval_minutes < 1 or interval_minutes > 10080:
        raise ValueError("interval_minutes must be between 1 and 10080 (7 days).")

    max_per_day = config.max_uploads_per_day
    if max_per_day is not None and max_per_day < 1:
        raise ValueError("max_uploads_per_day must be at least 1 when set.")

    ws_time = parse_hhmm(config.window_start, "window_start")
    we_time = parse_hhmm(config.window_end, "window_end")
    if mode == "daily_window" and we_time < ws_time:
        raise ValueError("window_end must be on or after window_start within the same day.")

    ref_now = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)
    if config.start_at is not None:
        start_utc = (
            config.start_at.replace(tzinfo=tz)
            if config.start_at.tzinfo is None
            else config.start_at
        ).astimezone(timezone.utc)
    else:
        start_utc = ref_now + timedelta(minutes=15)

    if start_utc <= ref_now:
        raise ValueError("Publishing start date and time cannot be in the past.")

    interval = timedelta(minutes=interval_minutes)
    slots: List[Tuple[datetime, datetime]] = []
    counts_by_day: dict[date, int] = {}
    existing_utc: List[datetime] = []
    for raw_dt in existing_scheduled_utc or ():
        dt = (raw_dt.replace(tzinfo=tz) if raw_dt.tzinfo is None else raw_dt).astimezone(timezone.utc)
        existing_utc.append(dt)
        ex_day = dt.astimezone(tz).date()
        counts_by_day[ex_day] = counts_by_day.get(ex_day, 0) + 1

    candidate_utc = start_utc

    def _next_day_start_utc(d: date) -> datetime:
        next_d = d + timedelta(days=1)
        if mode == "daily_window":
            return _local_wall_to_utc(next_d, ws_time, tz)
        return _local_wall_to_utc(next_d, time(0, 0), tz)

    safety = 0
    max_iterations = (count + len(existing_utc)) * 366 + 100
    while len(slots) < count:
        safety += 1
        if safety > max_iterations:
            raise ValueError("Could not compute schedule slots within a 1-year horizon.")

        local_dt = candidate_utc.astimezone(tz)
        local_day = local_dt.date()

        if mode == "daily_window":
            win_start_utc = _local_wall_to_utc(local_day, ws_time, tz)
            win_end_utc = _local_wall_to_utc(local_day, we_time, tz)
            if candidate_utc < win_start_utc:
                candidate_utc = win_start_utc
                continue
            if candidate_utc > win_end_utc:
                candidate_utc = _local_wall_to_utc(local_day + timedelta(days=1), ws_time, tz)
                continue

        if max_per_day is not None and counts_by_day.get(local_day, 0) >= max_per_day:
            candidate_utc = _next_day_start_utc(local_day)
            continue

        if existing_utc and collision_window_minutes > 0:
            min_gap_secs = collision_window_minutes * 60
            if any(abs((candidate_utc - ex).total_seconds()) < min_gap_secs for ex in existing_utc):
                candidate_utc = candidate_utc + interval
                continue

        if candidate_utc <= ref_now:
            candidate_utc = candidate_utc + interval
            continue

        local_dt = candidate_utc.astimezone(tz)
        slots.append((candidate_utc, local_dt))
        counts_by_day[local_dt.date()] = counts_by_day.get(local_dt.date(), 0) + 1
        candidate_utc = candidate_utc + interval

    return slots
