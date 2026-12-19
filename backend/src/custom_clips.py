"""Custom clip timings and AI-mode handling for single-task multi-clip generation.

Allows a caller (such as an MCP agent or user) to pass 1..20 explicit clip
timings (``custom_clips``) inside ONE task so all clips stay grouped in a
single Library folder, share one download and transcription pass, and run in
either of two AI modes:

- ``backend`` (default): Backend AI (Gemini / configured LLM) receives ONLY the
  supplied timing spans and their spoken transcript slices, and generates
  ``hook_title``, ``virality`` breakdown, ``hook_type``, ``relevance_score``,
  and ``reasoning`` without selecting different clips.
- ``external``: The external AI (OpenCode / Claude) performs the AI step
  itself and supplies ``hook_title``, scores, and metadata directly (or uses
  minimal grounded fallbacks), making zero backend LLM calls.
"""

from __future__ import annotations

import hashlib
import json
import math
import re
from typing import Any, Dict, List, Mapping, Optional, Sequence

VALID_AI_MODES = frozenset({"backend", "external"})
MAX_CUSTOM_CLIPS = 20
MIN_CUSTOM_CLIP_SECONDS = 1.0
END_TOLERANCE_SECONDS = 2.0
INVALID_CUSTOM_CLIPS = "INVALID_CUSTOM_CLIPS"
CUSTOM_CLIPS_KEY = "custom_clips"
AI_MODE_KEY = "ai_mode"
VALID_HOOK_TYPES = frozenset({"question", "statement", "statistic", "story", "contrast", "none"})

_CLOCK_RE = re.compile(r"^\d{1,3}:\d{2}(?::\d{2})?(?:\.\d+)?$")


class CustomClipError(ValueError):
    """Validation failure for custom_clips / ai_mode (HTTP 422)."""

    def __init__(self, message: str, **detail: Any):
        super().__init__(message)
        self.message = message
        self.detail = detail

    def to_detail(self) -> Dict[str, Any]:
        return {
            "code": INVALID_CUSTOM_CLIPS,
            "message": self.message,
            **self.detail,
        }


def parse_ai_mode(raw: Any) -> str:
    """Normalize and validate ``ai_mode`` ('backend' or 'external')."""
    if raw is None or (isinstance(raw, str) and not raw.strip()):
        return "backend"
    if not isinstance(raw, str):
        raise CustomClipError("ai_mode must be 'backend' or 'external'.")
    mode = raw.strip().lower()
    if mode not in VALID_AI_MODES:
        raise CustomClipError("ai_mode must be 'backend' or 'external'.")
    return mode


def parse_timestamp_seconds(value: Any, field_name: str) -> float:
    """Parse seconds from int/float or clock string ('MM:SS' or 'HH:MM:SS')."""
    if value is None or isinstance(value, bool):
        raise CustomClipError(f"{field_name} is required and must be seconds or MM:SS.")
    if isinstance(value, (int, float)):
        num = float(value)
        if not math.isfinite(num) or num < 0:
            raise CustomClipError(f"{field_name} must be zero or more seconds.")
        return round(num, 3)
    if isinstance(value, str):
        text = value.strip()
        if not text:
            raise CustomClipError(f"{field_name} is required and must be seconds or MM:SS.")
        if _CLOCK_RE.match(text):
            parts = text.split(":")
            if len(parts) == 2:
                minutes, secs = int(parts[0]), float(parts[1])
                if secs >= 60:
                    raise CustomClipError(f"Invalid seconds in {field_name}: '{value}'.")
                return round(minutes * 60.0 + secs, 3)
            hours, minutes, secs = int(parts[0]), int(parts[1]), float(parts[2])
            if minutes >= 60 or secs >= 60:
                raise CustomClipError(f"Invalid time in {field_name}: '{value}'.")
            return round(hours * 3600.0 + minutes * 60.0 + secs, 3)
        try:
            num = float(text)
        except ValueError as exc:
            raise CustomClipError(
                f"Invalid {field_name} '{value}'. Use seconds (e.g. 30) or MM:SS (e.g. '0:30')."
            ) from exc
        if not math.isfinite(num) or num < 0:
            raise CustomClipError(f"{field_name} must be zero or more seconds.")
        return round(num, 3)
    raise CustomClipError(f"Invalid {field_name} type.")


def _bounded_int(value: Any, name: str, lo: int, hi: int) -> Optional[int]:
    if value is None:
        return None
    if isinstance(value, bool):
        raise CustomClipError(f"{name} must be an integer between {lo} and {hi}.")
    try:
        num = int(round(float(value)))
    except (TypeError, ValueError) as exc:
        raise CustomClipError(f"{name} must be an integer between {lo} and {hi}.") from exc
    return max(lo, min(hi, num))


def _bounded_relevance(value: Any) -> Optional[float]:
    if value is None:
        return None
    if isinstance(value, bool):
        raise CustomClipError("relevance_score must be a number between 0.0 and 1.0.")
    try:
        num = float(value)
    except (TypeError, ValueError) as exc:
        raise CustomClipError("relevance_score must be a number between 0.0 and 1.0.") from exc
    if not math.isfinite(num):
        raise CustomClipError("relevance_score must be finite.")
    if 1.0 < num <= 100.0:
        num = num / 100.0
    return round(max(0.0, min(1.0, num)), 4)


def _split_total_virality(total: int) -> tuple[int, int, int, int]:
    base, rem = divmod(max(0, min(100, total)), 4)
    return (
        base + (1 if rem > 0 else 0),
        base + (1 if rem > 1 else 0),
        base + (1 if rem > 2 else 0),
        base,
    )


def parse_custom_clips(raw: Any) -> List[Dict[str, Any]]:
    """Validate and normalize ``custom_clips`` from a task-creation request."""
    if raw is None:
        return []
    if not isinstance(raw, list) or not raw:
        raise CustomClipError("custom_clips must be a non-empty array of clip timing objects.")
    if len(raw) > MAX_CUSTOM_CLIPS:
        raise CustomClipError(f"custom_clips supports at most {MAX_CUSTOM_CLIPS} clips per task.")

    normalized: List[Dict[str, Any]] = []
    for idx, item in enumerate(raw):
        if not isinstance(item, Mapping):
            raise CustomClipError(f"custom_clips[{idx}] must be an object.")
        raw_start = (
            item.get("start_seconds")
            if item.get("start_seconds") is not None
            else (item.get("start_time") if item.get("start_time") is not None else item.get("start"))
        )
        raw_end = (
            item.get("end_seconds")
            if item.get("end_seconds") is not None
            else (item.get("end_time") if item.get("end_time") is not None else item.get("end"))
        )
        start_s = parse_timestamp_seconds(raw_start, f"custom_clips[{idx}].start_seconds")
        end_s = parse_timestamp_seconds(raw_end, f"custom_clips[{idx}].end_seconds")
        if end_s <= start_s:
            raise CustomClipError(f"custom_clips[{idx}]: end_seconds must be after start_seconds.")
        if (end_s - start_s) < MIN_CUSTOM_CLIP_SECONDS:
            raise CustomClipError(
                f"custom_clips[{idx}] is too short ({end_s - start_s:.2f}s); minimum is {MIN_CUSTOM_CLIP_SECONDS:g}s."
            )

        entry: Dict[str, Any] = {
            "start_seconds": start_s,
            "end_seconds": end_s,
        }
        raw_title = item.get("hook_title") if item.get("hook_title") is not None else item.get("title")
        if raw_title is not None and str(raw_title).strip():
            entry["hook_title"] = str(raw_title).strip()[:160]
        if item.get("text") is not None and str(item.get("text")).strip():
            entry["text"] = str(item.get("text")).strip()[:5000]
        if item.get("reasoning") is not None and str(item.get("reasoning")).strip():
            entry["reasoning"] = str(item.get("reasoning")).strip()[:1000]
        if item.get("virality_reasoning") is not None and str(item.get("virality_reasoning")).strip():
            entry["virality_reasoning"] = str(item.get("virality_reasoning")).strip()[:1000]

        raw_hook_type = item.get("hook_type")
        if raw_hook_type is not None and str(raw_hook_type).strip():
            ht = str(raw_hook_type).strip().lower()[:40]
            entry["hook_type"] = ht if ht in VALID_HOOK_TYPES else "none"

        subscores = {
            k: _bounded_int(item.get(k), f"custom_clips[{idx}].{k}", 0, 25)
            for k in ("hook_score", "engagement_score", "value_score", "shareability_score")
        }
        virality_total = _bounded_int(
            item.get("virality_score"), f"custom_clips[{idx}].virality_score", 0, 100
        )
        if any(v is not None for v in subscores.values()):
            for k, v in subscores.items():
                entry[k] = v if v is not None else 15
            entry["virality_score"] = (
                virality_total
                if virality_total is not None
                else sum(entry[k] for k in ("hook_score", "engagement_score", "value_score", "shareability_score"))
            )
        elif virality_total is not None:
            entry["virality_score"] = virality_total
            hs, es, vs, ss = _split_total_virality(virality_total)
            entry["hook_score"] = hs
            entry["engagement_score"] = es
            entry["value_score"] = vs
            entry["shareability_score"] = ss

        rel = _bounded_relevance(item.get("relevance_score"))
        if rel is not None:
            entry["relevance_score"] = rel

        normalized.append(entry)
    return normalized


def validate_custom_clips_against_duration(
    custom_clips: Sequence[Dict[str, Any]],
    duration_seconds: float,
) -> List[Dict[str, Any]]:
    """Verify every custom timing fits inside ``duration_seconds`` and clamp end tolerance."""
    if not custom_clips:
        return []
    out: List[Dict[str, Any]] = []
    dur = float(duration_seconds)
    for idx, clip in enumerate(custom_clips):
        start_s = float(clip["start_seconds"])
        end_s = float(clip["end_seconds"])
        if start_s >= dur:
            raise CustomClipError(
                f"custom_clips[{idx}] starts at {start_s:g}s, past the video length ({dur:g}s).",
                duration_seconds=dur,
            )
        if end_s > dur + END_TOLERANCE_SECONDS:
            raise CustomClipError(
                f"custom_clips[{idx}] ends at {end_s:g}s, past the video length ({dur:g}s).",
                duration_seconds=dur,
            )
        clamped_end = round(min(end_s, dur), 3)
        if clamped_end - start_s < MIN_CUSTOM_CLIP_SECONDS:
            raise CustomClipError(
                f"custom_clips[{idx}] is shorter than {MIN_CUSTOM_CLIP_SECONDS:g}s after clamping to video end.",
                duration_seconds=dur,
            )
        updated = dict(clip)
        updated["end_seconds"] = clamped_end
        out.append(updated)
    return out


def custom_clips_fingerprint(custom_clips: Sequence[Mapping[str, Any]], ai_mode: str) -> str:
    """Stable digest identifying a task's exact custom timings and AI mode."""
    payload = {
        "ai_mode": ai_mode,
        "clips": [
            {
                "start": round(float(c["start_seconds"]), 3),
                "end": round(float(c["end_seconds"]), 3),
                **({"hook_title": c["hook_title"]} if c.get("hook_title") else {}),
            }
            for c in custom_clips
        ],
    }
    return hashlib.sha256(json.dumps(payload, sort_keys=True, separators=(",", ":")).encode("utf-8")).hexdigest()


def format_mmss_or_hhmmss(seconds: float) -> str:
    """Format seconds as MM:SS (with unbounded minutes, matching transcript labels)."""
    total = max(0, int(round(seconds)))
    minutes, secs = divmod(total, 60)
    return f"{minutes:02d}:{secs:02d}"
