#!/usr/bin/env python3
"""
MCP server for Clips-Cast-YT — an AI tool that turns long-form videos into short,
vertical, subtitled viral clips.

The server talks to the Clips-Cast-YT REST API. By default it targets the official
hosted instance at ``https://api.clipscast.app``; set ``CLIPSCAST_API_URL`` to
use a self-hosted backend. Authenticate by creating an API key in your Clips-Cast-YT
account and exposing it as ``CLIPSCAST_API_KEY``.

Typical workflow:
    1. ``clipscast_create_clip_task`` with a YouTube URL  -> returns a task_id
       (``workflow`` picks highlights, a series, topic clips, a recap or a trailer)
    2. ``clipscast_wait_for_task`` (or poll ``clipscast_get_task``) until done
    3. ``clipscast_list_clips`` / ``clipscast_download_clip`` to retrieve results
"""

from __future__ import annotations

import asyncio
import functools
import json
import os
import re
import time
import unicodedata
from dataclasses import replace
from typing import Annotated, Any, Awaitable, Callable, Optional

from mcp.server.fastmcp import Context, FastMCP
from mcp.server.auth.middleware.auth_context import get_access_token
from pydantic import Field

try:  # Python 3.10 lacks typing.Literal niceties only in edge cases; import is fine.
    from typing import Literal
except ImportError:  # pragma: no cover
    from typing_extensions import Literal  # type: ignore

from .auth import AuthHelp, ClipsCastApiKeyVerifier
from .client import AuthNotConfiguredError, ClipsCastClient, ClipsCastError
from .config import load_settings
from .http_app import build_http_app
from .oauth import build_oauth_routes

SETTINGS = load_settings()
CLIENT = ClipsCastClient(SETTINGS)


MCP_INSTRUCTIONS = """You are connected to Clips-Cast-YT (`clipscast`), an AI video clipping and multi-channel YouTube batch-publishing studio.

Follow this automatic two-phase workflow whenever the user provides video links, local video files, or asks to clip and publish:

PHASE 1 — HARDWARE-SAFE VIDEO CLIPPING
1. Always call `clipscast_health` first to check connectivity and read `health.limits` (`video_job_user_concurrency`, `clip_render_concurrency`, `video_worker_max_jobs`, `default_max_clips`). Strictly respect those `.env` concurrency and clip-count limits so you never overwhelm the user's machine.
2. If the user provides **1 video** (YouTube/supported URL, or local file uploaded via `clipscast_upload_video`), start it directly with `clipscast_create_clip_task`.
3. If the user provides **2 or more videos**, launch parallel sub-agents (1 video per sub-agent) or `clipscast_create_clip_tasks_batch` within the reported concurrency limits, passing any user-specified `max_clips`, `youtube_category_id`/`youtube_category_name`, and `youtube_language`.
4. Wait for all clipping jobs with `clipscast_wait_for_tasks` (re-calling with `pending_task_ids` if `all_finished` is false). Every sub-agent must return its completed clip IDs, Clips-Cast-YT generated `hook_title` values, and `text` transcripts to the main agent.

PHASE 2 — YOUTUBE CHANNEL ASSIGNMENT, DRAFT REVIEW & BATCH PUBLISHING
1. Call `clipscast_youtube_list_channels` and `clipscast_youtube_list_categories` to inspect all connected YouTube channels, languages, and exact category IDs.
2. **Never guess or assume** destination YouTube channels or niches: if the user already specified target channels/categories, route each clip/video accordingly (batching across one or multiple channels as requested). If they did not specify, present the connected channels and ask them before scheduling/uploading.
3. For every clip, use **Clips-Cast-YT's generated `hook_title`** as the YouTube `title`, write a concise SEO `description` and `tags`, enable `auto_subtitles=True` using the clip's transcript in the requested/channel BCP-47 language (e.g., `en-IN`, `en`, `hi`), and keep YouTube compliance defaults (`paid_promotion=False`, `contains_synthetic_media=False`, `selfDeclaredMadeForKids=False`).
4. Default scheduling timing when the user does not give explicit timestamps:
   - **1 video without a time:** `publish_now=True` (instant upon confirmation).
   - **2 or more videos (batch) without a time:** `publish_now=False` with `interval_minutes=60` (1-hour gap between slots).
5. Always **save as a draft (`save_as_draft=True`, default)** unless the user explicitly instructed to upload/publish immediately:
   - **Draft / Confirmation Mode (default):** Call `clipscast_youtube_schedule_batch(..., save_as_draft=True)`. Show the full draft summary (channels, titles, categories, subtitle languages, schedule times) and **wait** for the user's explicit confirmation ("yes, go for it" / "upload it"). You can edit any drafted video anytime via `clipscast_youtube_update_item`. Once confirmed, call `clipscast_youtube_batch_action(batch_id, "confirm")` to publish/schedule.
   - **Direct Upload Mode:** Only if the user explicitly specified target channel(s) and explicitly commanded immediate upload/publish without waiting, call `clipscast_youtube_schedule_batch(..., save_as_draft=False, preview_only=False)`.
   - **Local Save Mode:** If the user wants files saved locally instead of (or in addition to) YouTube upload, call `clipscast_download_clip` / `clipscast_export_clip`."""


def _build_mcp() -> FastMCP:
    # Authentication is applied by the HTTP app (see http_app.py), identically
    # on every transport, rather than by FastMCP's own per-transport apps.
    return FastMCP(
        "clipscast_mcp",
        host=SETTINGS.mcp_host,
        port=SETTINGS.mcp_port,
        instructions=MCP_INSTRUCTIONS,
    )


def _public_url() -> str:
    return SETTINGS.mcp_public_url or f"http://{SETTINGS.mcp_host}:{SETTINGS.mcp_port}"


def build_app(server: Optional[FastMCP] = None):
    """The ASGI app for ``CLIPSCAST_MCP_TRANSPORT=http`` (both transports)."""
    verifier = (
        ClipsCastApiKeyVerifier(SETTINGS.api_url, SETTINGS.timeout)
        if SETTINGS.mcp_require_bearer_auth
        else None
    )
    oauth_routes = None
    if verifier is not None and SETTINGS.oauth_enabled:
        oauth_routes = build_oauth_routes(
            public_url=_public_url(),
            app_url=SETTINGS.app_url,
            api_url=SETTINGS.api_url,
            secret=SETTINGS.mcp_oauth_secret or "",
            verifier=verifier,
            docs_url=AuthHelp.docs_url,
        )
    return build_http_app(
        server or mcp,
        public_url=_public_url(),
        app_url=SETTINGS.app_url,
        verifier=verifier,
        mount_path=SETTINGS.mcp_mount_path,
        oauth_routes=oauth_routes,
    )


mcp = _build_mcp()

ProcessingMode = Literal["fast", "balanced", "quality"]
OutputFormat = Literal["vertical", "vertical_fit", "vertical_pan", "vertical_split", "original"]
ExportPreset = Literal["tiktok", "reels", "shorts"]
TERMINAL_STATES = {"completed", "error", "cancelled"}
VALID_OUTPUT_FORMATS = {"vertical", "vertical_fit", "vertical_pan", "vertical_split", "original"}

# Mirrors backend/src/workflows/options.py so bad requests fail here with a clear
# message instead of a 422 round trip. The backend stays the authority.
WORKFLOWS = ("highlights", "series", "topic", "recap", "trailer")
TOPIC_MIN_CHARS, TOPIC_MAX_CHARS = 2, 120
INSTRUCTIONS_MAX_CHARS = 500
SERIES_MIN_PARTS, SERIES_MAX_PARTS = 2, 10
# Dynamic edits: mirrors EditStyle in backend/src/edit_fx/contracts.py (defaults included) so a bad value fails
# here with a clear message. The backend validates again and stays the authority.
INTENSITIES = ("off", "subtle", "bold", "max")
MUSIC_MOODS = ("auto", "hype", "chill", "dramatic", "funny", "inspiring", "dark", "aggressive")
GRADES = ("auto", "none", "punchy", "warm", "teal_orange", "noir", "vhs", "dream")
CENSORS = ("off", "bleep", "bleep_bar", "bleep_pixelate")
EDIT_STYLE_DEFAULTS: dict = {
    "intensity": "off", "sfx": True, "music": True, "music_mood": "auto", "zooms": True, "shake": True,
    "transitions": True, "speed": True, "censor": "bleep_bar", "grade": "auto", "grain": False,
    "progress_bar": False, "loop_ending": False, "wait_for_it": True, "reactions": False,
}
_EDIT_STYLE_CHOICES = {"intensity": INTENSITIES, "music_mood": MUSIC_MOODS, "grade": GRADES, "censor": CENSORS}
# Invisible characters the backend strips before measuring (ZWJ/ZWNJ are kept).
_INVISIBLE = re.compile("[\u00ad\u180e\u200b\u2060\ufeff\u202a-\u202e\u2066-\u2069]")
_LINE_BREAKS = re.compile("\r\n|[\r\u2028\u2029\u0085\u000b\u000c]")
_INLINE_SPACE = re.compile(r"[^\S\n]+")
_SPACE_AROUND_NEWLINES = re.compile(r" ?\n ?")
_EXTRA_NEWLINES = re.compile(r"\n{3,}")
# One Han, kana or Hangul character is already a searchable word.
_ONE_CHARACTER_WORD = re.compile(
    "^[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af\U00020000-\U0003134f]$"
)


# --------------------------------------------------------------------------- #
# Helpers
# --------------------------------------------------------------------------- #
def _json(data: object) -> str:
    return json.dumps(data, indent=2, default=str, ensure_ascii=False)


def _client() -> ClipsCastClient:
    access_token = get_access_token()
    if access_token and access_token.token:
        return ClipsCastClient(
            replace(
                SETTINGS,
                api_key=access_token.token,
                user_id=None,
                auth_secret=None,
            )
        )
    return CLIENT


def tool_errors(func: Callable[..., Awaitable[str]]) -> Callable[..., Awaitable[str]]:
    """Wrap a tool so backend/auth errors come back as readable text, not stack traces."""

    @functools.wraps(func)
    async def wrapper(*args, **kwargs) -> str:
        try:
            return await func(*args, **kwargs)
        except AuthNotConfiguredError as exc:
            return f"Error: {exc}"
        except ClipsCastError as exc:
            return f"Error: {exc}"
        except Exception as exc:  # pragma: no cover - defensive
            return f"Error: unexpected {type(exc).__name__}: {exc}"

    return wrapper


def _normalize_text(value: str, *, keep_newlines: bool) -> str:
    """Normalize like the API (``normalize_text`` in workflows/options.py): NFC,
    one kind of line break, no control or invisible characters, single spaces,
    at most one blank line (newlines only when ``keep_newlines``)."""
    text = unicodedata.normalize("NFC", value or "")
    text = _LINE_BREAKS.sub("\n", text).replace("\t", " ")
    if not keep_newlines:
        text = text.replace("\n", " ")
    text = "".join(
        ch for ch in text if ch == "\n" or unicodedata.category(ch) not in ("Cc", "Cs")
    )
    text = _INVISIBLE.sub("", text)
    text = _INLINE_SPACE.sub(" ", text)
    if keep_newlines:
        text = _SPACE_AROUND_NEWLINES.sub("\n", text)
        text = _EXTRA_NEWLINES.sub("\n\n", text)
    return text.strip()


def _workflow_fields(
    workflow: str,
    topic: str,
    part_count: int,
    instructions: str,
    max_clips: Optional[int] = None,
) -> dict:
    """Validate the workflow arguments and return the request fields they add.

    Plain highlights with no custom max_clips add nothing, so the request stays
    minimal unless workflow options are requested.
    """
    workflow = (workflow or "highlights").strip().lower()
    if workflow not in WORKFLOWS:
        raise ClipsCastError("workflow must be highlights, series, topic, recap or trailer.")

    fields: dict = {} if workflow == "highlights" else {"workflow": workflow}
    if max_clips is not None:
        if isinstance(max_clips, bool) or not isinstance(max_clips, int) or not 1 <= max_clips <= 20:
            raise ClipsCastError("max_clips must be an integer between 1 and 20.")
        if workflow == "highlights":
            fields["workflow_options"] = {"advanced": {"max_clips": int(max_clips)}}
    cleaned_topic = _normalize_text(topic, keep_newlines=False)
    if workflow == "topic":
        searchable = any(ch.isalnum() for ch in cleaned_topic) and (
            len(cleaned_topic) >= TOPIC_MIN_CHARS or _ONE_CHARACTER_WORD.match(cleaned_topic)
        )
        if not searchable:
            raise ClipsCastError("topic is required for workflow='topic': name the subject to look for, e.g. 'pricing'.")
        if len(cleaned_topic) > TOPIC_MAX_CHARS:
            raise ClipsCastError(f"topic must be at most {TOPIC_MAX_CHARS} characters.")
        fields["workflow_options"] = {"topic": cleaned_topic}
    elif cleaned_topic:
        raise ClipsCastError("topic is only used with workflow='topic'.")

    if part_count:
        if workflow != "series":
            raise ClipsCastError("part_count is only used with workflow='series'.")
        if not SERIES_MIN_PARTS <= part_count <= SERIES_MAX_PARTS:
            raise ClipsCastError("part_count must be 0 (auto) or 2 to 10.")
        fields["workflow_options"] = {"part_count": int(part_count)}

    cleaned_instructions = _normalize_text(instructions, keep_newlines=True)
    if len(cleaned_instructions) > INSTRUCTIONS_MAX_CHARS:
        raise ClipsCastError(f"instructions must be at most {INSTRUCTIONS_MAX_CHARS} characters.")
    if cleaned_instructions:
        fields["instructions"] = cleaned_instructions
    return fields


def _edit_style_field(intensity: str, edit_style: Optional[dict]) -> dict:
    """The ``edit_style`` request field, or nothing.

    ``edit_style`` passes the API's keys through (validated here and again by the server); ``intensity`` is a
    shortcut for ``edit_style["intensity"]`` and wins when both are given. The body carries ``edit_style`` only when
    the resulting intensity is not "off", so a plain request is exactly what it was before dynamic edits. Sent in the
    API's canonical form: sorted, only the keys that differ from the defaults, ``intensity`` always present.
    """
    if edit_style is not None and not isinstance(edit_style, dict):
        raise ClipsCastError("edit_style must be an object, e.g. {\"intensity\": \"bold\", \"music\": false}.")
    style = dict(EDIT_STYLE_DEFAULTS)
    for key, value in (edit_style or {}).items():
        if key not in EDIT_STYLE_DEFAULTS:
            known = ", ".join(sorted(EDIT_STYLE_DEFAULTS))
            raise ClipsCastError(f"edit_style has no key '{key}'. Known keys: {known}.")
        choices = _EDIT_STYLE_CHOICES.get(key)
        if choices is not None:
            if value not in choices:
                raise ClipsCastError(f"edit_style.{key} must be one of: {', '.join(choices)}.")
        elif not isinstance(value, bool):
            raise ClipsCastError(f"edit_style.{key} must be true or false.")
        style[key] = value
    shortcut = (intensity or "").strip().lower()
    if shortcut and shortcut != "off":
        if shortcut not in INTENSITIES:
            raise ClipsCastError("intensity must be off, subtle, bold or max.")
        style["intensity"] = shortcut
    if style["intensity"] == "off":
        return {}
    return {
        "edit_style": {
            key: style[key] for key in sorted(style) if key == "intensity" or style[key] != EDIT_STYLE_DEFAULTS[key]
        }
    }


async def _edit_styles_enabled(client: Any) -> bool:
    """Whether dynamic edits are on for this account (``GET /tasks/edit-styles``). Unauthenticated or any error: no."""
    try:
        info = await client.request("GET", "/tasks/edit-styles")
    except ClipsCastError:
        return False
    return isinstance(info, dict) and info.get("enabled") is True


def _safe_filename(name: str, default: str) -> str:
    """Reduce an arbitrary string to a safe ``.mp4`` basename (no path traversal)."""
    base = os.path.basename((name or "").strip()) or default
    base = re.sub(r"[^A-Za-z0-9._-]", "_", base)
    if not base.lower().endswith(".mp4"):
        base = f"{base}.mp4"
    return base


def _build_youtube_publishing_field(
    *,
    category_id: str = "",
    category_name: str = "",
    language: str = "",
    channel_ids: Optional[list[str]] = None,
    auto_schedule: bool = False,
) -> Optional[dict]:
    meta: dict = {}
    if category_id and str(category_id).strip():
        meta["category_id"] = str(category_id).strip()[:32]
    if category_name and str(category_name).strip():
        meta["category_name"] = str(category_name).strip()[:120]
    if language and str(language).strip():
        meta["language"] = str(language).strip()[:16]
    if channel_ids:
        cleaned = [str(cid).strip() for cid in channel_ids if str(cid).strip()]
        if cleaned:
            meta["channel_ids"] = cleaned
    if auto_schedule:
        meta["auto_schedule"] = True
    return meta or None


def _build_clip_task_body(
    *,
    url: str = "",
    title: str = "",
    processing_mode: str = "fast",
    output_format: str = "vertical",
    add_subtitles: bool = True,
    caption_template: str = "default",
    include_broll: bool = False,
    font_family: str = "",
    font_size: int = 0,
    font_color: str = "",
    cut_long_pauses: bool = True,
    remove_filler_words: bool = True,
    clip_length: str = "auto",
    max_clips: Optional[int] = None,
    workflow: str = "highlights",
    topic: str = "",
    part_count: int = 0,
    instructions: str = "",
    intensity: str = "off",
    edit_style: Optional[dict] = None,
    start_seconds: Optional[float] = None,
    end_seconds: Optional[float] = None,
    live_minutes: int = 0,
    keep_clipping: bool = False,
    youtube_category_id: str = "",
    youtube_category_name: str = "",
    youtube_language: str = "",
    youtube_channel_ids: Optional[list[str]] = None,
    auto_schedule_youtube: bool = False,
) -> dict:
    cleaned_url = (url or "").strip()
    if len(cleaned_url) < 4:
        raise ClipsCastError(
            "url is required. Pass a YouTube, Twitch or Kick URL, direct video URL, or upload://... ref."
        )
    if clip_length not in {"auto", "short", "medium", "long"}:
        raise ClipsCastError("clip_length must be auto, short, medium, or long")

    workflow_fields = _workflow_fields(workflow, topic, part_count, instructions, max_clips=max_clips)
    edit_fields = _edit_style_field(intensity, edit_style)

    normalized_mode = processing_mode if processing_mode in {"fast", "balanced", "quality"} else "fast"
    normalized_format = output_format if output_format in VALID_OUTPUT_FORMATS else "vertical"

    source: dict = {"url": cleaned_url[:2000]}
    cleaned_title = (title or "").strip()
    if cleaned_title:
        source["title"] = cleaned_title[:300]
    for name, value in (("start_seconds", start_seconds), ("end_seconds", end_seconds)):
        if value is None:
            continue
        if isinstance(value, bool) or not isinstance(value, (int, float)) or value < 0:
            raise ClipsCastError(f"{name} must be zero or more seconds")
        source[name] = value
    if start_seconds is not None and end_seconds is not None and end_seconds <= start_seconds:
        raise ClipsCastError("end_seconds must be after start_seconds")
    if live_minutes or keep_clipping:
        if start_seconds is not None or end_seconds is not None:
            raise ClipsCastError("Use live_minutes/keep_clipping for a live stream, or start/end seconds, not both")
        if isinstance(live_minutes, bool) or not isinstance(live_minutes, int) or not 0 <= live_minutes <= 360:
            raise ClipsCastError("live_minutes must be 1-360")
        source["live"] = {"window_seconds": (live_minutes or 30) * 60, "follow": bool(keep_clipping)}

    body: dict = {
        "source": source,
        "processing_mode": normalized_mode,
        "clip_length": clip_length,
        "output_format": normalized_format,
        "add_subtitles": add_subtitles,
        "caption_template": (caption_template or "default").strip()[:50] or "default",
        "include_broll": include_broll,
    }

    font_options: dict = {}
    cleaned_font_family = (font_family or "").strip()
    if cleaned_font_family:
        font_options["font_family"] = cleaned_font_family[:100]
    if font_size:
        font_options["font_size"] = max(12, min(72, int(font_size)))
    cleaned_font_color = (font_color or "").strip()
    if re.match(r"^#[0-9A-Fa-f]{6}$", cleaned_font_color):
        font_options["font_color"] = cleaned_font_color
    if font_options:
        body["font_options"] = font_options

    body["cut_long_pauses"] = bool(cut_long_pauses)
    body["remove_filler_words"] = bool(remove_filler_words)
    body.update(workflow_fields)
    body.update(edit_fields)

    yt_meta = _build_youtube_publishing_field(
        category_id=youtube_category_id,
        category_name=youtube_category_name,
        language=youtube_language,
        channel_ids=youtube_channel_ids,
        auto_schedule=auto_schedule_youtube,
    )
    if yt_meta:
        body["youtube_publishing"] = yt_meta

    return body


def _parse_tags(value: Any) -> Optional[list[str]]:
    if isinstance(value, str):
        tags = [t.strip() for t in value.split(",") if t.strip()]
        return tags
    if isinstance(value, list):
        return [str(t).strip() for t in value if str(t).strip()]
    return None


def _build_youtube_batch_payload(
    *,
    items: list[dict],
    channel_ids: Optional[list[str]] = None,
    assignment_mode: str = "split_evenly",
    scheduling_mode: str = "continuous",
    publish_now: Optional[bool] = None,
    start_at: str = "",
    interval_minutes: int = 60,
    timezone_name: str = "",
    window_start: str = "",
    window_end: str = "",
    max_uploads_per_day: Optional[int] = None,
    privacy_status: str = "",
    category_id: str = "",
    category_name: str = "",
    language: str = "",
    auto_subtitles: Optional[bool] = None,
    subtitle_language: str = "",
    tags: Optional[list[str]] = None,
    batch_name: str = "",
    confirm: bool = False,
) -> dict:
    if not isinstance(items, list) or not items:
        raise ClipsCastError("items must contain at least one clip or upload_url entry.")
    mode = (assignment_mode or "split_evenly").strip().lower()
    if mode not in {"per_item", "all_channels", "split_evenly"}:
        raise ClipsCastError("assignment_mode must be 'per_item', 'all_channels', or 'split_evenly'.")

    default_channels = [str(c).strip() for c in (channel_ids or []) if str(c).strip()]
    assignments: list[dict] = []
    used_channel_ids: set[str] = set()

    for idx, raw in enumerate(items):
        if not isinstance(raw, dict):
            raise ClipsCastError(f"items[{idx}] must be an object.")
        clip_id = str(raw.get("clip_id") or "").strip()
        upload_url = str(raw.get("upload_url") or "").strip()
        if not clip_id and not upload_url:
            raise ClipsCastError(f"items[{idx}] needs either clip_id or upload_url.")

        target_channels: list[str] = []
        if isinstance(raw.get("channel_ids"), list) and raw["channel_ids"]:
            target_channels = [str(c).strip() for c in raw["channel_ids"] if str(c).strip()]
        elif raw.get("social_account_id"):
            target_channels = [str(raw["social_account_id"]).strip()]
        elif default_channels:
            if mode == "all_channels":
                target_channels = list(default_channels)
            elif mode == "split_evenly":
                target_channels = [default_channels[idx % len(default_channels)]]
            else:
                target_channels = [default_channels[0]]

        if not target_channels:
            raise ClipsCastError(
                f"items[{idx}] has no destination channel. Pass channel_ids (globally or per item) "
                "or social_account_id from clipscast_youtube_list_channels."
            )

        for ch_id in target_channels:
            used_channel_ids.add(ch_id)
            entry: dict = {"social_account_id": ch_id}
            if clip_id:
                entry["clip_id"] = clip_id
            else:
                entry["upload_url"] = upload_url
            for key in (
                "title", "description", "category_id", "category_name", "language",
                "privacy_status", "scheduled_at", "subtitle_content",
                "subtitle_language", "subtitle_name", "source_title", "publish_mode",
            ):
                if raw.get(key) not in (None, ""):
                    entry[key] = raw[key]
            item_tags = _parse_tags(raw.get("tags")) if "tags" in raw else tags
            if item_tags is not None:
                entry["tags"] = item_tags
            if "auto_subtitles" in raw:
                entry["auto_subtitles"] = bool(raw["auto_subtitles"])
            elif auto_subtitles is not None:
                entry["auto_subtitles"] = bool(auto_subtitles)
            if "notify_subscribers" in raw:
                entry["notify_subscribers"] = bool(raw["notify_subscribers"])
            assignments.append(entry)

    effective_publish_now = (
        (len(assignments) == 1 and not (start_at and start_at.strip()))
        if publish_now is None
        else bool(publish_now)
    )
    ch_cfg_template: dict = {
        "publish_mode": "immediate" if effective_publish_now else "scheduled",
        "scheduling_mode": scheduling_mode if scheduling_mode in {"continuous", "daily_window"} else "continuous",
        "interval_minutes": max(1, min(10080, int(interval_minutes or 60))),
    }
    if timezone_name:
        ch_cfg_template["timezone"] = timezone_name
    if start_at and not effective_publish_now:
        ch_cfg_template["start_at"] = start_at
    if window_start:
        ch_cfg_template["window_start"] = window_start
    if window_end:
        ch_cfg_template["window_end"] = window_end
    if max_uploads_per_day is not None:
        ch_cfg_template["max_uploads_per_day"] = max(1, int(max_uploads_per_day))
    if privacy_status:
        ch_cfg_template["privacy_status"] = privacy_status.strip().lower()
    if category_id:
        ch_cfg_template["category_id"] = str(category_id).strip()
    if category_name:
        ch_cfg_template["category_name"] = str(category_name).strip()
    if language:
        ch_cfg_template["language"] = str(language).strip()
    if auto_subtitles is not None:
        ch_cfg_template["auto_subtitles"] = bool(auto_subtitles)
    if subtitle_language:
        ch_cfg_template["subtitle_language"] = str(subtitle_language).strip()

    body: dict = {
        "assignments": assignments,
        "channel_configs": {ch_id: dict(ch_cfg_template) for ch_id in used_channel_ids},
        "confirm": bool(confirm),
    }
    if batch_name and batch_name.strip():
        body["name"] = batch_name.strip()[:255]
    if timezone_name and timezone_name.strip():
        body["timezone"] = timezone_name.strip()
    return body


# --------------------------------------------------------------------------- #
# Public, unauthenticated tools
# --------------------------------------------------------------------------- #
@mcp.tool(
    name="clipscast_health",
    annotations={
        "title": "Clips-Cast-YT Health & Config",
        "readOnlyHint": True,
        "destructiveHint": False,
        "idempotentHint": True,
        "openWorldHint": True,
    },
)
@tool_errors
async def clipscast_health() -> str:
    """Report Clips-Cast-YT API status and how this MCP server is configured.

    Use this first to confirm connectivity and that credentials are set up. It
    requires no authentication and reveals no secrets.

    Returns:
        str: JSON with the configured ``api_url``, ``auth_mode``
        (one of ``api_key``/``signed_headers``/``unsigned_user_id``/``none``),
        whether the server is ``authenticated``, the download directory, and the
        backend's reported version/status.
    """
    root = await _client().request("GET", "/", authenticated=False)
    health = await _client().request("GET", "/health", authenticated=False)
    return _json(
        {
            "configured": {
                "api_url": SETTINGS.api_url,
                "auth_mode": "bearer_token" if get_access_token() else SETTINGS.auth_mode,
                "authenticated": bool(get_access_token()) or SETTINGS.is_authenticated,
                "download_dir": SETTINGS.download_dir,
                "mcp_transport": SETTINGS.mcp_transport,
            },
            "backend": root,
            "health": health,
        }
    )


@mcp.tool(
    name="clipscast_list_caption_templates",
    annotations={
        "title": "List Caption Templates",
        "readOnlyHint": True,
        "destructiveHint": False,
        "idempotentHint": True,
        "openWorldHint": True,
    },
)
@tool_errors
async def clipscast_list_caption_templates() -> str:
    """List the caption/subtitle templates available for clip generation.

    Each template id (e.g. ``default``, ``hormozi``, ``mrbeast``) can be passed
    as ``caption_template`` to ``clipscast_create_clip_task``. No auth required.
    When the configured account has dynamic edits (``clipscast_list_edit_styles``),
    the list also holds the animated templates (``fx: true``: ``highlighter_swipe``,
    ``emoji_drop``, ``behind_head``; ``requires`` says if one needs a face or a person matte).

    Returns:
        str: JSON ``{"templates": [{"id", "name", "description", "animation",
        "font_family", "font_size", "font_color", ...}]}``.
    """
    client = _client()
    # Animated (dynamic edits) templates are listed only for accounts that may use them.
    if await _edit_styles_enabled(client):
        data = await client.request("GET", "/caption-templates", params={"include": "fx"}, authenticated=False)
    else:
        data = await client.request("GET", "/caption-templates", authenticated=False)
    return _json(data)


@mcp.tool(
    name="clipscast_list_transitions",
    annotations={
        "title": "List Transition Effects",
        "readOnlyHint": True,
        "destructiveHint": False,
        "idempotentHint": True,
        "openWorldHint": True,
    },
)
@tool_errors
async def clipscast_list_transitions() -> str:
    """List available video transition effects. No auth required.

    Returns:
        str: JSON ``{"transitions": [{"name", "display_name", "file_path"}]}``.
    """
    data = await _client().request("GET", "/transitions", authenticated=False)
    return _json(data)


@mcp.tool(
    name="clipscast_broll_status",
    annotations={
        "title": "B-roll Availability",
        "readOnlyHint": True,
        "destructiveHint": False,
        "idempotentHint": True,
        "openWorldHint": True,
    },
)
@tool_errors
async def clipscast_broll_status() -> str:
    """Report whether automatic B-roll overlays are configured on the backend.

    If ``configured`` is false, passing ``include_broll=true`` when creating a
    task has no effect. No auth required.

    Returns:
        str: JSON ``{"configured": bool, "provider": str | null}``.
    """
    data = await _client().request("GET", "/broll/status", authenticated=False)
    return _json(data)


# --------------------------------------------------------------------------- #
# Authenticated tools — discovery & account
# --------------------------------------------------------------------------- #
@mcp.tool(
    name="clipscast_list_fonts",
    annotations={
        "title": "List Fonts",
        "readOnlyHint": True,
        "destructiveHint": False,
        "idempotentHint": True,
        "openWorldHint": True,
    },
)
@tool_errors
async def clipscast_list_fonts() -> str:
    """List subtitle fonts available to the authenticated account.

    Any returned ``name`` can be used as ``font_family`` in
    ``clipscast_create_clip_task``. Requires authentication.

    Returns:
        str: JSON ``{"fonts": [{"name", "display_name", ...}]}``.
    """
    data = await _client().request("GET", "/fonts")
    return _json(data)


@mcp.tool(
    name="clipscast_billing_summary",
    annotations={
        "title": "Billing & Usage Summary",
        "readOnlyHint": True,
        "destructiveHint": False,
        "idempotentHint": True,
        "openWorldHint": True,
    },
)
@tool_errors
async def clipscast_billing_summary() -> str:
    """Get the authenticated account's plan, usage and remaining minutes.

    Plans are metered in minutes of source video per month; a video uses its
    full length (rounded up to the minute). Useful before creating tasks to
    check whether the remaining minutes cover the next video. Requires
    authentication.

    Returns:
        str: JSON with ``plan`` (``pro`` or ``scale``, shown as Creator),
        ``subscription_status``, ``usage_minutes``, ``minute_limit``,
        ``remaining_minutes``, ``output_short_side`` (720 or 1080),
        ``can_schedule_posts``, ``upgrade_required`` and ``monetization_enabled``.
    """
    data = await _client().request("GET", "/tasks/billing/summary")
    return _json(data)


# --------------------------------------------------------------------------- #
# Authenticated tools — task lifecycle
# --------------------------------------------------------------------------- #
@mcp.tool(
    name="clipscast_create_clip_task",
    annotations={
        "title": "Create Clipping Task",
        "readOnlyHint": False,
        "destructiveHint": False,
        "idempotentHint": False,
        "openWorldHint": True,
    },
)
@tool_errors
async def clipscast_create_clip_task(
    url: str = "",
    title: str = "",
    processing_mode: str = "fast",
    output_format: str = "vertical",
    add_subtitles: bool = True,
    caption_template: str = "default",
    include_broll: bool = False,
    font_family: str = "",
    font_size: int = 0,
    font_color: str = "",
    cut_long_pauses: bool = True,
    remove_filler_words: bool = True,
    clip_length: str = "auto",
    max_clips: Annotated[
        Optional[int],
        Field(default=None, description="Target clip count for highlights (e.g. 3, 5, 6, 8, or 10; up to 20)."),
    ] = None,
    workflow: str = "highlights",
    topic: str = "",
    part_count: int = 0,
    instructions: str = "",
    intensity: str = "off",
    edit_style: Optional[dict] = None,
    start_seconds: Optional[float] = None,
    end_seconds: Optional[float] = None,
    live_minutes: int = 0,
    keep_clipping: bool = False,
    youtube_category_id: str = "",
    youtube_category_name: str = "",
    youtube_language: str = "",
    youtube_channel_ids: Optional[list[str]] = None,
    auto_schedule_youtube: bool = False,
) -> str:
    """Create a Clips-Cast-YT task that downloads a video and generates viral short clips.

    Processing is asynchronous: this returns immediately with a ``task_id``.
    Track progress with ``clipscast_wait_for_task`` (or ``clipscast_wait_for_tasks``
    for multiple links) or ``clipscast_get_task``, then fetch results with
    ``clipscast_list_clips`` / ``clipscast_download_clip`` or schedule them with
    ``clipscast_youtube_schedule_batch``.

    Requires authentication. On the hosted service a paid plan / available quota
    may be required (a 402 error indicates this — see ``clipscast_billing_summary``).

    workflow: what to make. "highlights" (default) = the best standalone clips.
    "series" = one story split into ordered, numbered parts (Part 1..N) cut on
    clean shared boundaries; clip_length sets part length; part_count 0 = auto
    or 2-10. "topic" = every strong standalone moment about `topic` (required);
    fails with code topic_not_found and suggested topics when the video barely
    covers it. "recap" = ONE short video covering the main points in order;
    clip_length sets total length. "trailer" = ONE short teaser that never
    reveals the payoff; clip_length sets total length. Series/recap/trailer need
    videos of at least 2/3/3 minutes. instructions: optional free-text editorial
    guidance for any workflow (max 500 characters), e.g. "skip the sponsor read"
    or "focus on the hiring story".

    Dynamic edits: ``intensity`` ("off", "subtle", "bold", "max") edits like
    short-form editors do (subtle ≈ podcast clips, bold ≈ Hormozi, max ≈ MrBeast):
    hard reframes that hold, short pushes, hits on cuts and graphics, a steady
    music bed and the odd flash at a cut; ``edit_style`` fine-tunes them with the
    API's keys (sfx, music, music_mood, zooms, transitions, censor, grade, grain,
    progress_bar, loop_ending, reactions; shake, speed and wait_for_it are accepted
    but never placed automatically). Animated caption templates
    (``highlighter_swipe``, ``emoji_drop``, ``behind_head``) work with intensity off too.
    Both need dynamic edits on for the account (403 DYNAMIC_EDITS_NOT_AVAILABLE);
    ``clipscast_list_edit_styles`` tells you first.

    Long videos: a video longer than the plan's per-video limit fails with 422
    VIDEO_TOO_LONG (``detail.duration_seconds``, ``max_duration_seconds``,
    ``range_allowed``). Pass ``start_seconds``/``end_seconds`` to clip one part
    of it instead (highlights only): the part may be up to the plan's limit and
    at least 60 s, only the part is downloaded and processed, and only its
    minutes are charged. Clip timestamps stay on the full video's timeline.
    An invalid part fails with 422 INVALID_SOURCE_RANGE.

    Live streams (Creator plan): a link to a stream that is live right now (a
    Twitch or Kick channel, a YouTube live or ``youtube.com/@channel/live``) fails
    with 422 LIVE_STREAM_DETECTED (``detail.live.elapsed_seconds``,
    ``detail.can_clip_live``) unless you say what to clip: ``live_minutes`` clips
    its newest N minutes, ``keep_clipping`` keeps clipping until the stream ends
    (a new task every 30 minutes, ``live_session_id`` in the result). Without the
    Creator plan this fails with 402 LIVE_REQUIRES_CREATOR. Only the minutes of
    stream clipped are charged.

    Workflows other than plain highlights may not be enabled for every account
    (403 WORKFLOW_NOT_AVAILABLE); ``clipscast_list_workflows`` tells you first.
    A failed workflow task ends with ``status: error`` and an ``error_code``
    (e.g. ``topic_not_found``, with ``workflow_plan.error.details.suggested_topics``),
    and its minutes are refunded.

    Args:
        url: YouTube, Twitch, Kick, direct video URL, or ``upload://...`` reference
            returned by ``clipscast_upload_video``.
        title: Optional task title.
        processing_mode: 'fast' | 'balanced' | 'quality'.
        output_format: 'vertical' | 'vertical_fit' (full frame on 9:16) | 'vertical_pan' | 'vertical_split' | 'original'.
        add_subtitles: Whether to burn in subtitles.
        caption_template: Caption template id.
        include_broll: Whether to add B-roll overlays.
        font_family / font_size / font_color: Optional subtitle styling overrides.
        cut_long_pauses: Shorten long silences to a natural breath (default on).
        remove_filler_words: Cut disfluencies like "um" and "uh" (default on).
        clip_length: auto, short, medium or long. Highlights and topic clips: per
            clip, auto (15-60s), short (15-30s), medium (30-60s), long (60-120s).
            Series: per part, auto (45-150s), short (30-60s), medium (45-90s),
            long (90-175s). Recap: total, auto (scales with the video), short
            (~45s), medium (~75s), long (~2 min). Trailer: total, auto (~30s),
            short (~20s), medium (~40s), long (~60s).
        workflow: 'highlights' | 'series' | 'topic' | 'recap' | 'trailer'.
        topic: The subject to find (workflow='topic' only), max 120 characters.
        part_count: Series parts, 0 = auto or 2-10 (workflow='series' only).
        instructions: Optional editorial guidance for any workflow, max 500 characters.
        intensity: Dynamic edits: 'off' (default) | 'subtle' | 'bold' | 'max'.
        edit_style: Optional dynamic-edits settings, e.g. {"music": false, "censor": "bleep"};
            "intensity" may be set here too (the intensity argument wins when not "off").
        start_seconds: Optional start of the part to clip, in seconds into the video
            (default 0 when only end_seconds is given).
        end_seconds: Optional end of the part to clip, in seconds into the video
            (default: the video's end when only start_seconds is given).
        live_minutes: Live streams only: clip the newest N minutes (1-360; 0 = not live,
            or 30 with keep_clipping).
        keep_clipping: Live streams only: keep clipping every 30 minutes until the stream ends.
        youtube_category_id: Optional YouTube category id (e.g. "20" for Gaming,
            "22" for People & Blogs). Attached to the task so generated clips carry it.
        youtube_category_name: Optional YouTube category name (e.g. "Gaming").
        youtube_language: Optional BCP-47 video language code (e.g. "en", "hi", "es").
        youtube_channel_ids: Optional YouTube channel account ids from
            ``clipscast_youtube_list_channels`` to target for this video's clips.
        auto_schedule_youtube: Automatically schedule generated clips to
            ``youtube_channel_ids`` as soon as clipping finishes.

    Returns:
        str: JSON ``{"task_id": str, "job_id": str, "message": str}`` on success.
    """
    body = _build_clip_task_body(
        url=url,
        title=title,
        processing_mode=processing_mode,
        output_format=output_format,
        add_subtitles=add_subtitles,
        caption_template=caption_template,
        include_broll=include_broll,
        font_family=font_family,
        font_size=font_size,
        font_color=font_color,
        cut_long_pauses=cut_long_pauses,
        remove_filler_words=remove_filler_words,
        clip_length=clip_length,
        max_clips=max_clips,
        workflow=workflow,
        topic=topic,
        part_count=part_count,
        instructions=instructions,
        intensity=intensity,
        edit_style=edit_style,
        start_seconds=start_seconds,
        end_seconds=end_seconds,
        live_minutes=live_minutes,
        keep_clipping=keep_clipping,
        youtube_category_id=youtube_category_id,
        youtube_category_name=youtube_category_name,
        youtube_language=youtube_language,
        youtube_channel_ids=youtube_channel_ids,
        auto_schedule_youtube=auto_schedule_youtube,
    )

    data = await _client().request("POST", "/tasks/", json_body=body)
    return _json(data)


@mcp.tool(
    name="clipscast_create_clip",
    annotations={
        "title": "Create Clip",
        "readOnlyHint": False,
        "destructiveHint": False,
        "idempotentHint": False,
        "openWorldHint": True,
    },
)
@tool_errors
async def clipscast_create_clip(url: str = "") -> str:
    """Create a Clips-Cast-YT highlights task from a YouTube or direct video URL.

    This is a compatibility alias for clients that fail to pass arguments to
    the richer ``clipscast_create_clip_task`` tool. Pass the video URL in the
    ``url`` argument. For a series, topic clips, a recap or a trailer, use
    ``clipscast_create_clip_task`` with ``workflow``.
    """
    return await clipscast_create_clip_task(url=url)


@mcp.tool(
    name="clipscast_list_workflows",
    annotations={
        "title": "List Workflows",
        "readOnlyHint": True,
        "destructiveHint": False,
        "idempotentHint": True,
        "openWorldHint": True,
    },
)
@tool_errors
async def clipscast_list_workflows() -> str:
    """List what this account can make and each workflow's limits.

    Call this before passing a ``workflow`` other than ``highlights`` (or any
    ``instructions``) to ``clipscast_create_clip_task``. When ``enabled`` is
    false, only plain highlights without instructions are available. Requires
    authentication.

    Returns:
        str: JSON ``{"enabled": bool, "workflows": [{"id", "available",
        "min_source_seconds", "part_count"?: {"min", "max"}, "lengths"?: {...}}],
        "topic_max_chars": 120, "instructions_max_chars": 500}``. Series
        ``lengths`` are part [min, max] seconds per clip_length; recap and
        trailer ``lengths`` are total target seconds (recap auto: null, it
        scales with the video).
    """
    data = await _client().request("GET", "/tasks/workflows")
    return _json(data)


@mcp.tool(
    name="clipscast_list_edit_styles",
    annotations={
        "title": "List Edit Styles",
        "readOnlyHint": True,
        "destructiveHint": False,
        "idempotentHint": True,
        "openWorldHint": True,
    },
)
@tool_errors
async def clipscast_list_edit_styles() -> str:
    """Whether this account has dynamic edits, and what they offer.

    Call this before passing ``intensity``, ``edit_style`` or an animated
    caption template to ``clipscast_create_clip_task``. When ``enabled`` is
    false, use intensity "off" and a classic caption template. Requires
    authentication.

    Returns:
        str: JSON ``{"enabled": bool, "intensities": [...], "defaults": {...},
        "settings": [{"key", "type", "default", "choices"?}], "music_moods": [...],
        "grades": [...], "templates": [animated caption template ids],
        "reactions_available": bool}``.
    """
    data = await _client().request("GET", "/tasks/edit-styles")
    return _json(data)


@mcp.tool(
    name="clipscast_list_tasks",
    annotations={
        "title": "List Tasks",
        "readOnlyHint": True,
        "destructiveHint": False,
        "idempotentHint": True,
        "openWorldHint": True,
    },
)
@tool_errors
async def clipscast_list_tasks(
    limit: Annotated[
        int,
        Field(default=50, description="Maximum number of tasks to return.", ge=1, le=200),
    ] = 50,
    offset: Annotated[
        int,
        Field(default=0, description="Tasks to skip; pass the previous page's next_offset.", ge=0),
    ] = 0,
) -> str:
    """List the authenticated user's clipping tasks, newest first.

    Requires authentication.

    Args:
        limit: Maximum tasks to return (1-200, default 50).
        offset: Tasks to skip (default 0). Use ``next_offset`` from the previous page.

    Returns:
        str: JSON ``{"tasks": [{"id", "status", "progress", "title", ...}], "total": int,
        "total_count": int, "has_more": bool, "next_offset": int | null}``. ``total`` counts
        this page; ``total_count`` every task.
    """
    params = {"limit": limit, **({"offset": offset} if offset else {})}
    data = await _client().request("GET", "/tasks/", params=params)
    return _json(data)


@mcp.tool(
    name="clipscast_get_task",
    annotations={
        "title": "Get Task",
        "readOnlyHint": True,
        "destructiveHint": False,
        "idempotentHint": True,
        "openWorldHint": True,
    },
)
@tool_errors
async def clipscast_get_task(
    task_id: Annotated[str, Field(description="The task id returned by create_clip_task.", min_length=1)],
) -> str:
    """Get a task's status, progress and generated clips.

    Requires authentication and ownership of the task.

    Args:
        task_id: The task id.

    Returns:
        str: JSON of the task including ``status`` (queued/processing/completed/
        error/cancelled), ``progress`` (0-100), ``progress_message`` and a
        ``clips`` array (each with ``id``, ``filename``, timing and scores).
        Workflow tasks add ``workflow``, ``workflow_options``, ``workflow_plan``
        (title, parts, points, beats, topic coverage, notes) and, on failure,
        ``error_code``; their clips carry ``workflow_role`` (part/topic/recap/
        trailer), ``part_number`` (series) and ``workflow_meta``.
    """
    data = await _client().request("GET", f"/tasks/{task_id}")
    return _json(data)


@mcp.tool(
    name="clipscast_wait_for_task",
    annotations={
        "title": "Wait For Task",
        "readOnlyHint": True,
        "destructiveHint": False,
        "idempotentHint": True,
        "openWorldHint": True,
    },
)
@tool_errors
async def clipscast_wait_for_task(
    task_id: Annotated[str, Field(description="The task id to wait on.", min_length=1)],
    timeout_seconds: Annotated[
        int,
        Field(default=600, description="Give up after this many seconds.", ge=5, le=3600),
    ] = 600,
    poll_interval_seconds: Annotated[
        int,
        Field(default=5, description="Seconds between status checks.", ge=2, le=60),
    ] = 5,
    clip_job_id: Annotated[
        str,
        Field(default="", description="A clip edit's job_id (from a 202 response) to wait on instead of the task."),
    ] = "",
    ctx: Optional[Context] = None,
) -> str:
    """Poll a task until it finishes (completed/error/cancelled) or times out.

    Convenience wrapper around ``clipscast_get_task`` for the asynchronous
    pipeline. Reports progress while waiting. Requires authentication.

    Edits to clips with dynamic edits (new task settings, captions, trim, split,
    merge) run on the video worker: the API answers 202 with
    ``{"status": "queued", "job_id", "kind"}``. Pass that ``job_id`` as
    ``clip_job_id`` to wait for it; the task is fetched again once it is done.

    Args:
        task_id: The task id to wait on.
        timeout_seconds: Max seconds to wait (5-3600, default 600).
        poll_interval_seconds: Seconds between polls (2-60, default 5).
        clip_job_id: Optional pending clip job to wait on.

    Returns:
        str: JSON ``{"status", "progress", "timed_out": bool, "task": {...}}``.
        When ``status`` is ``completed`` the ``task.clips`` array holds results.
        With ``clip_job_id``: ``{"status": "done"|"failed"|..., "progress",
        "timed_out", "job": {...}, "task"?: {...}}``.
    """
    deadline = time.monotonic() + timeout_seconds
    job_id = (clip_job_id or "").strip().lower()
    if job_id:
        if not re.fullmatch(r"[0-9a-f]{32}", job_id):
            raise ClipsCastError("clip_job_id must be the 32-character job_id from a 202 response.")
        return await _wait_for_clip_job(task_id, job_id, deadline, timeout_seconds, poll_interval_seconds, ctx)
    last: dict = {}

    async def poll_until_finished() -> None:
        nonlocal last
        while True:
            last = await _client().request("GET", f"/tasks/{task_id}")
            status = str(last.get("status", "unknown"))
            if ctx is not None:
                try:
                    await ctx.report_progress(
                        progress=float(last.get("progress") or 0) / 100.0,
                        message=f"{status}: {last.get('progress_message', '')}",
                    )
                except Exception:
                    pass
            if status in TERMINAL_STATES:
                return
            await asyncio.sleep(poll_interval_seconds)

    try:
        await asyncio.wait_for(poll_until_finished(), timeout=timeout_seconds)
    except asyncio.TimeoutError:
        # A progress notification can stall after the final status arrives.
        pass

    status = str(last.get("status", "unknown"))
    timed_out = status not in TERMINAL_STATES
    result = {
        "status": status,
        "progress": last.get("progress", 0),
        "timed_out": timed_out,
        "task": last,
    }
    if timed_out:
        result["message"] = f"Still '{status}' after {timeout_seconds}s; poll again later."
    return _json(result)


async def _wait_for_clip_job(
    task_id: str, job_id: str, deadline: float, timeout_seconds: int, poll_interval_seconds: int, ctx: Optional[Context]
) -> str:
    """Poll ``GET /tasks/{id}/clip-jobs/{job_id}`` until the job is done or failed (the API polls every 2 s too)."""
    path = f"/tasks/{task_id}/clip-jobs/{job_id}"
    while True:
        job = await _client().request("GET", path)
        status = str(job.get("status", "unknown"))
        progress = job.get("progress", 0)
        if ctx is not None:
            try:
                await ctx.report_progress(progress=float(progress or 0), message=f"clip job {status}")
            except Exception:
                pass
        if status == "done":
            task = await _client().request("GET", f"/tasks/{task_id}")
            return _json({"status": status, "progress": 1.0, "timed_out": False, "job": job, "task": task})
        if status == "failed":
            return _json({"status": status, "progress": progress, "timed_out": False, "job": job})
        if time.monotonic() >= deadline:
            return _json(
                {
                    "status": status,
                    "progress": progress,
                    "timed_out": True,
                    "message": f"Clip job still '{status}' after {timeout_seconds}s; poll again later.",
                    "job": job,
                }
            )
        await asyncio.sleep(poll_interval_seconds)


@mcp.tool(
    name="clipscast_list_clips",
    annotations={
        "title": "List Clips",
        "readOnlyHint": True,
        "destructiveHint": False,
        "idempotentHint": True,
        "openWorldHint": True,
    },
)
@tool_errors
async def clipscast_list_clips(
    task_id: Annotated[str, Field(description="The task id whose clips to list.", min_length=1)],
) -> str:
    """List the generated clips for a task. Requires authentication.

    Args:
        task_id: The task id.

    Returns:
        str: JSON ``{"task_id", "clips": [{"id", "filename", "start_time",
        "end_time", "virality_score", ...}], "total_clips": int}``.
    """
    data = await _client().request("GET", f"/tasks/{task_id}/clips")
    return _json(data)


# --------------------------------------------------------------------------- #
# Authenticated tools — retrieval (download to disk)
# --------------------------------------------------------------------------- #
@mcp.tool(
    name="clipscast_download_clip",
    annotations={
        "title": "Download Clip",
        "readOnlyHint": True,
        "destructiveHint": False,
        "idempotentHint": True,
        "openWorldHint": True,
    },
)
@tool_errors
async def clipscast_download_clip(
    task_id: Annotated[str, Field(description="The task id that owns the clip.", min_length=1)],
    clip_id: Annotated[str, Field(description="The clip id (from clipscast_list_clips).", min_length=1)],
    filename: Annotated[
        Optional[str],
        Field(default=None, description="Optional output filename; '.mp4' is enforced.", max_length=200),
    ] = None,
) -> str:
    """Download a generated clip's MP4 to the local download directory.

    The file is saved under ``CLIPSCAST_DOWNLOAD_DIR`` (default
    ``./clipscast-downloads``). Requires authentication and task ownership.

    Args:
        task_id: The owning task id.
        clip_id: The clip id to download.
        filename: Optional output filename.

    Returns:
        str: JSON ``{"path": str, "filename": str, "bytes": int}`` — the absolute
        local path of the saved MP4.
    """
    out_name = _safe_filename(filename or "", default=f"clip_{clip_id}.mp4")
    result = await _client().download(
        f"/tasks/{task_id}/clips/{clip_id}/file", SETTINGS.download_dir, out_name
    )
    return _json(result)


@mcp.tool(
    name="clipscast_export_clip",
    annotations={
        "title": "Export Clip (Platform Preset)",
        "readOnlyHint": True,
        "destructiveHint": False,
        "idempotentHint": True,
        "openWorldHint": True,
    },
)
@tool_errors
async def clipscast_export_clip(
    task_id: Annotated[str, Field(description="The task id that owns the clip.", min_length=1)],
    clip_id: Annotated[str, Field(description="The clip id to export.", min_length=1)],
    preset: Annotated[
        ExportPreset,
        Field(default="tiktok", description="Export preset: 'tiktok', 'reels' or 'shorts'."),
    ] = "tiktok",
    filename: Annotated[
        Optional[str],
        Field(default=None, description="Optional output filename; '.mp4' is enforced.", max_length=200),
    ] = None,
) -> str:
    """Export a clip re-encoded for a social platform and save the MP4 locally.

    Presets (tiktok/reels/shorts) produce 1080x1920 H.264 with platform-tuned
    bitrates. Saved under ``CLIPSCAST_DOWNLOAD_DIR``. Requires authentication.

    Args:
        task_id: The owning task id.
        clip_id: The clip id to export.
        preset: 'tiktok' | 'reels' | 'shorts'.
        filename: Optional output filename.

    Returns:
        str: JSON ``{"path": str, "filename": str, "bytes": int}``.
    """
    out_name = _safe_filename(filename or "", default=f"clip_{clip_id}_{preset}.mp4")
    result = await _client().download(
        f"/tasks/{task_id}/clips/{clip_id}/export",
        SETTINGS.download_dir,
        out_name,
        params={"preset": preset},
    )
    return _json(result)


# --------------------------------------------------------------------------- #
# Authenticated tools — management
# --------------------------------------------------------------------------- #
@mcp.tool(
    name="clipscast_cancel_task",
    annotations={
        "title": "Cancel Task",
        "readOnlyHint": False,
        "destructiveHint": True,
        "idempotentHint": True,
        "openWorldHint": True,
    },
)
@tool_errors
async def clipscast_cancel_task(
    task_id: Annotated[str, Field(description="The task id to cancel.", min_length=1)],
) -> str:
    """Cancel a queued or processing task. Requires authentication.

    Args:
        task_id: The task id to cancel.

    Returns:
        str: JSON ``{"message": str}``.
    """
    data = await _client().request("POST", f"/tasks/{task_id}/cancel")
    return _json(data)


@mcp.tool(
    name="clipscast_resume_task",
    annotations={
        "title": "Retry Generation",
        "readOnlyHint": False,
        "destructiveHint": False,
        "idempotentHint": False,
        "openWorldHint": True,
    },
)
@tool_errors
async def clipscast_resume_task(
    task_id: Annotated[str, Field(description="The task id to retry.", min_length=1)],
) -> str:
    """Re-queue a cancelled or errored task for processing. Requires authentication.

    Args:
        task_id: The task id to retry.

    Returns:
        str: JSON ``{"message": str, "job_id": str}``.
    """
    data = await _client().request("POST", f"/tasks/{task_id}/resume")
    return _json(data)


@mcp.tool(
    name="clipscast_delete_task",
    annotations={
        "title": "Delete Task",
        "readOnlyHint": False,
        "destructiveHint": True,
        "idempotentHint": True,
        "openWorldHint": True,
    },
)
@tool_errors
async def clipscast_delete_task(
    task_id: Annotated[str, Field(description="The task id to delete.", min_length=1)],
) -> str:
    """Permanently delete a task and all of its generated clips.

    This cannot be undone. Requires authentication and task ownership.

    Args:
        task_id: The task id to delete.

    Returns:
        str: JSON ``{"message": str}``.
    """
    data = await _client().request("DELETE", f"/tasks/{task_id}")
    return _json(data)


# --------------------------------------------------------------------------- #
# Parallel multi-video clipping & local video upload
# --------------------------------------------------------------------------- #
@mcp.tool(
    name="clipscast_create_clip_tasks_batch",
    annotations={
        "title": "Create Multiple Clipping Tasks in Parallel",
        "readOnlyHint": False,
        "destructiveHint": False,
        "idempotentHint": False,
        "openWorldHint": True,
    },
)
@tool_errors
async def clipscast_create_clip_tasks_batch(
    tasks: Annotated[
        list[dict],
        Field(
            description=(
                "List of 1-15 videos to clip in parallel. Each item must have 'url' "
                "(YouTube/Twitch/Kick/direct URL or 'upload://...') and may override "
                "title, workflow, topic, part_count, instructions, clip_length, "
                "processing_mode, output_format, add_subtitles, caption_template, "
                "youtube_category_id, youtube_category_name, youtube_language, "
                "youtube_channel_ids, and auto_schedule_youtube."
            )
        ),
    ],
    processing_mode: str = "fast",
    output_format: str = "vertical",
    clip_length: str = "auto",
    max_clips: Annotated[
        Optional[int],
        Field(default=None, description="Default clip count per video for highlights (e.g. 3, 5, 6, 8, or 10; up to 20)."),
    ] = None,
    workflow: str = "highlights",
    add_subtitles: bool = True,
    caption_template: str = "default",
    instructions: str = "",
    youtube_category_id: str = "",
    youtube_category_name: str = "",
    youtube_language: str = "",
    youtube_channel_ids: Optional[list[str]] = None,
    auto_schedule_youtube: bool = False,
) -> str:
    """Launch clipping pipelines for multiple YouTube/video links concurrently.

    Ideal when a creator provides 2-15 links (or local upload:// refs) at once:
    creates all clipping tasks in parallel, tagging each with its target YouTube
    category/genre and language if supplied, and returns all ``task_id`` values.
    Follow up with ``clipscast_wait_for_tasks`` to monitor all tasks together.
    """
    if not isinstance(tasks, list) or not 1 <= len(tasks) <= 15:
        raise ClipsCastError("tasks must list 1 to 15 video items.")

    client = _client()

    async def _submit_one(index: int, item: dict) -> dict:
        if not isinstance(item, dict):
            return {"index": index, "ok": False, "error": "Task item must be an object."}
        try:
            body = _build_clip_task_body(
                url=str(item.get("url") or ""),
                title=str(item.get("title") or ""),
                processing_mode=str(item.get("processing_mode") or processing_mode),
                output_format=str(item.get("output_format") or output_format),
                add_subtitles=bool(item.get("add_subtitles", add_subtitles)),
                caption_template=str(item.get("caption_template") or caption_template),
                include_broll=bool(item.get("include_broll", False)),
                cut_long_pauses=bool(item.get("cut_long_pauses", True)),
                remove_filler_words=bool(item.get("remove_filler_words", True)),
                clip_length=str(item.get("clip_length") or clip_length),
                max_clips=item.get("max_clips") if item.get("max_clips") is not None else max_clips,
                workflow=str(item.get("workflow") or workflow),
                topic=str(item.get("topic") or ""),
                part_count=int(item.get("part_count") or 0),
                instructions=str(item.get("instructions") or instructions),
                intensity=str(item.get("intensity") or "off"),
                edit_style=item.get("edit_style") if isinstance(item.get("edit_style"), dict) else None,
                start_seconds=item.get("start_seconds"),
                end_seconds=item.get("end_seconds"),
                live_minutes=int(item.get("live_minutes") or 0),
                keep_clipping=bool(item.get("keep_clipping", False)),
                youtube_category_id=str(item.get("youtube_category_id") or youtube_category_id),
                youtube_category_name=str(item.get("youtube_category_name") or youtube_category_name),
                youtube_language=str(item.get("youtube_language") or youtube_language),
                youtube_channel_ids=(
                    item.get("youtube_channel_ids")
                    if isinstance(item.get("youtube_channel_ids"), list)
                    else youtube_channel_ids
                ),
                auto_schedule_youtube=bool(
                    item.get("auto_schedule_youtube", auto_schedule_youtube)
                ),
            )
            created = await client.request("POST", "/tasks/", json_body=body)
            return {
                "index": index,
                "ok": True,
                "url": body["source"]["url"],
                "task_id": created.get("task_id"),
                "job_id": created.get("job_id"),
                "youtube_publishing": body.get("youtube_publishing"),
            }
        except ClipsCastError as exc:
            return {"index": index, "ok": False, "url": item.get("url"), "error": str(exc)}

    results = await asyncio.gather(*(_submit_one(i, item) for i, item in enumerate(tasks)))
    succeeded = [r for r in results if r.get("ok")]
    failed = [r for r in results if not r.get("ok")]
    return _json(
        {
            "submitted": len(results),
            "succeeded": len(succeeded),
            "failed": len(failed),
            "task_ids": [r["task_id"] for r in succeeded if r.get("task_id")],
            "results": list(results),
        }
    )


@mcp.tool(
    name="clipscast_wait_for_tasks",
    annotations={
        "title": "Wait for Multiple Tasks",
        "readOnlyHint": True,
        "destructiveHint": False,
        "idempotentHint": True,
        "openWorldHint": True,
    },
)
@tool_errors
async def clipscast_wait_for_tasks(
    task_ids: Annotated[list[str], Field(description="1-15 task IDs to wait for.")],
    timeout_seconds: Annotated[
        int,
        Field(
            default=90,
            description=(
                "Max seconds to wait per call (default 90s to avoid client tool timeouts; "
                "re-call with still-running task_ids if all_finished is false)."
            ),
            ge=5,
            le=1800,
        ),
    ] = 90,
    poll_interval_seconds: Annotated[float, Field(default=5.0, ge=1.0, le=30.0)] = 5.0,
    ctx: Optional[Context] = None,
) -> str:
    """Wait concurrently until multiple clipping tasks finish or ``timeout_seconds`` elapses.

    Reports aggregate progress on every poll and returns cleanly before client tool
    timeouts so callers can re-poll any remaining ``in_progress`` task IDs.
    """
    cleaned_ids = [str(tid).strip() for tid in task_ids if str(tid).strip()]
    if not 1 <= len(cleaned_ids) <= 15:
        raise ClipsCastError("task_ids must list 1 to 15 task IDs.")

    client = _client()
    deadline = time.monotonic() + float(timeout_seconds)
    latest: dict[str, dict] = {}
    pending = list(cleaned_ids)

    while pending:
        async def _fetch(tid: str) -> tuple[str, dict]:
            data = await client.request("GET", f"/tasks/{tid}")
            return tid, data

        batch = await asyncio.gather(*(_fetch(tid) for tid in pending), return_exceptions=True)
        next_pending: list[str] = []
        for idx, res in enumerate(batch):
            tid = pending[idx]
            if isinstance(res, Exception):
                latest[tid] = {"task_id": tid, "status": "error", "error": str(res)}
                continue
            _, data = res
            latest[tid] = data
            status = str(data.get("status") or "").lower()
            if status not in TERMINAL_STATES:
                next_pending.append(tid)
        pending = next_pending
        if ctx is not None:
            try:
                pcts = [float((latest.get(tid) or {}).get("progress") or 0) for tid in cleaned_ids]
                avg = (sum(pcts) / max(1, len(pcts))) / 100.0
                done_count = len(cleaned_ids) - len(pending)
                await ctx.report_progress(
                    progress=avg,
                    message=f"{done_count}/{len(cleaned_ids)} finished ({int(avg * 100)}% avg)",
                )
            except Exception:
                pass
        if not pending or time.monotonic() >= deadline:
            break
        await asyncio.sleep(min(float(poll_interval_seconds), max(0.5, deadline - time.monotonic())))

    completed = []
    failed = []
    in_progress = []
    for tid in cleaned_ids:
        item = latest.get(tid) or {"task_id": tid, "status": "unknown"}
        status = str(item.get("status") or "").lower()
        summary = {
            "task_id": tid,
            "status": status,
            "progress": item.get("progress"),
            "progress_message": item.get("progress_message"),
            "source_title": item.get("source_title"),
            "clip_count": len(item.get("clips") or []),
            "youtube_publishing": item.get("youtube_publishing"),
            "error": item.get("error") or item.get("message") if status == "error" else None,
            "clips": [
                {
                    "clip_id": c.get("id"),
                    "hook_title": c.get("hook_title"),
                    "virality_score": c.get("virality_score"),
                    "duration": c.get("duration"),
                    "text": c.get("text"),
                }
                for c in (item.get("clips") or [])
            ],
        }
        if status == "completed":
            completed.append(summary)
        elif status in {"error", "cancelled"}:
            failed.append(summary)
        else:
            in_progress.append(summary)

    payload: dict[str, Any] = {
        "all_finished": len(in_progress) == 0,
        "completed_count": len(completed),
        "failed_count": len(failed),
        "in_progress_count": len(in_progress),
        "completed": completed,
        "failed": failed,
        "in_progress": in_progress,
    }
    if in_progress:
        payload["pending_task_ids"] = [entry["task_id"] for entry in in_progress]
        payload["hint"] = (
            "Some tasks are still processing. Call clipscast_wait_for_tasks again with "
            "pending_task_ids so you do not hit tool idle timeouts."
        )
    return _json(payload)


@mcp.tool(
    name="clipscast_upload_video",
    annotations={
        "title": "Upload Local Video File",
        "readOnlyHint": False,
        "destructiveHint": False,
        "idempotentHint": False,
        "openWorldHint": True,
    },
)
@tool_errors
async def clipscast_upload_video(
    file_path: Annotated[
        str,
        Field(description="Local path to a video file (.mp4, .mov, .mkv, .webm) on this machine.", min_length=1),
    ],
) -> str:
    """Upload a local video file to the backend and get an ``upload://...`` reference.

    Use the returned ``video_path`` as ``url`` in ``clipscast_create_clip_task``
    (to extract clips) OR as ``upload_url`` in ``clipscast_youtube_schedule_batch``
    (to batch-schedule finished videos directly to YouTube). Requires local stdio
    transport when reading files on your own computer.
    """
    data = await _client().upload_file("/upload", file_path, field_name="video")
    return _json(data)


# --------------------------------------------------------------------------- #
# Authenticated tools — YouTube Publishing Center (channels, genres, batches)
# --------------------------------------------------------------------------- #
@mcp.tool(
    name="clipscast_youtube_list_channels",
    annotations={
        "title": "List Connected YouTube Channels",
        "readOnlyHint": True,
        "destructiveHint": False,
        "idempotentHint": True,
        "openWorldHint": True,
    },
)
@tool_errors
async def clipscast_youtube_list_channels() -> str:
    """List connected YouTube channels, IDs, default categories/languages, and caption capability."""
    data = await _client().request("GET", "/api/integrations/youtube/channels")
    return _json(data)


@mcp.tool(
    name="clipscast_youtube_list_categories",
    annotations={
        "title": "List YouTube Categories / Genres",
        "readOnlyHint": True,
        "destructiveHint": False,
        "idempotentHint": True,
        "openWorldHint": True,
    },
)
@tool_errors
async def clipscast_youtube_list_categories(
    region_code: Annotated[
        str,
        Field(default="", description="Optional 2-letter region code (e.g. 'IN', 'US'). Leave empty for default."),
    ] = "",
) -> str:
    """List YouTube video categories (genres) and IDs (e.g. 20=Gaming, 22=People & Blogs, 28=Tech)."""
    params = {"regionCode": region_code.strip().upper()} if region_code.strip() else None
    data = await _client().request("GET", "/api/integrations/youtube/categories", params=params)
    return _json(data)


@mcp.tool(
    name="clipscast_youtube_list_ready_clips",
    annotations={
        "title": "List Clips Ready for YouTube",
        "readOnlyHint": True,
        "destructiveHint": False,
        "idempotentHint": True,
        "openWorldHint": True,
    },
)
@tool_errors
async def clipscast_youtube_list_ready_clips(
    task_id: str = "",
    limit: Annotated[int, Field(default=120, ge=1, le=300)] = 120,
) -> str:
    """List generated clips available for YouTube batch publishing, optionally filtered by ``task_id``."""
    params: dict[str, Any] = {"limit": limit}
    if task_id.strip():
        params["task_id"] = task_id.strip()
    data = await _client().request("GET", "/api/integrations/youtube/ready-clips", params=params)
    return _json(data)


@mcp.tool(
    name="clipscast_youtube_quota",
    annotations={
        "title": "Check YouTube Upload Quota",
        "readOnlyHint": True,
        "destructiveHint": False,
        "idempotentHint": True,
        "openWorldHint": True,
    },
)
@tool_errors
async def clipscast_youtube_quota() -> str:
    """Check today's YouTube publishing upload count, remaining slots, and daily quota limit."""
    data = await _client().request("GET", "/api/integrations/youtube/quota")
    return _json(data)


@mcp.tool(
    name="clipscast_youtube_analytics",
    annotations={
        "title": "Get Uploaded YouTube Video Analytics & Winning Niches",
        "readOnlyHint": True,
        "destructiveHint": False,
        "idempotentHint": True,
        "openWorldHint": True,
    },
)
@tool_errors
async def clipscast_youtube_analytics(
    days: Annotated[int, Field(default=30, ge=1, le=90)] = 30,
) -> str:
    """Get uploaded YouTube video views/likes/comments, YouTube Analytics watch time, and category performance breakdown."""
    data = await _client().request(
        "GET", "/api/integrations/youtube/analytics", params={"days": days}
    )
    return _json(data)


@mcp.tool(
    name="clipscast_youtube_discover_trends",
    annotations={
        "title": "Discover Shining YouTube Videos by Category or Topic",
        "readOnlyHint": True,
        "destructiveHint": False,
        "idempotentHint": True,
        "openWorldHint": True,
    },
)
@tool_errors
async def clipscast_youtube_discover_trends(
    category_id: str = "",
    region_code: str = "IN",
    query: str = "",
    limit: Annotated[int, Field(default=12, ge=1, le=25)] = 12,
) -> str:
    """Find top trending, most-viewed, and high-engagement YouTube videos in a category or keyword niche.

    Returns video items with ``url``, ``title``, ``views``, ``likes``, ``comments``, and
    ``engagement_rate`` so you can immediately pass top URLs into ``clipscast_create_clip_task``
    or ``clipscast_create_clip_tasks_batch``.
    """
    params: dict[str, Any] = {"regionCode": region_code.strip().upper() or "IN", "limit": limit}
    if category_id.strip():
        params["categoryId"] = category_id.strip()
    if query.strip():
        params["query"] = query.strip()
    data = await _client().request("GET", "/api/integrations/youtube/discover", params=params)
    return _json(data)


@mcp.tool(
    name="clipscast_youtube_schedule_batch",
    annotations={
        "title": "Schedule or Preview YouTube Batch Upload",
        "readOnlyHint": False,
        "destructiveHint": False,
        "idempotentHint": False,
        "openWorldHint": True,
    },
)
@tool_errors
async def clipscast_youtube_schedule_batch(
    items: Annotated[
        list[dict],
        Field(
            description=(
                "List of clips or uploaded videos to schedule. Each object must specify "
                "'clip_id' OR 'upload_url' ('upload://...'), and may override: "
                "channel_ids (list) or social_account_id (str), title, description, tags "
                "(list or comma-separated), category_id, category_name, language (BCP-47 e.g. 'en', 'hi'), "
                "privacy_status ('private'|'unlisted'|'public'), scheduled_at (ISO datetime), "
                "auto_subtitles (bool, generates SRT from clip transcript), subtitle_content (raw .srt/.vtt), "
                "subtitle_language, subtitle_name, source_title, publish_mode ('scheduled'|'immediate')."
            )
        ),
    ],
    channel_ids: Optional[list[str]] = None,
    assignment_mode: str = "split_evenly",
    scheduling_mode: str = "continuous",
    publish_now: Optional[bool] = None,
    start_at: str = "",
    interval_minutes: int = 60,
    timezone_name: str = "",
    window_start: str = "",
    window_end: str = "",
    max_uploads_per_day: Optional[int] = None,
    privacy_status: str = "",
    category_id: str = "",
    category_name: str = "",
    language: str = "",
    auto_subtitles: Optional[bool] = None,
    subtitle_language: str = "",
    tags: Optional[list[str]] = None,
    batch_name: str = "",
    preview_only: bool = False,
    save_as_draft: bool = True,
) -> str:
    """Batch-schedule (or save as draft / preview) clips and local uploads across one or more YouTube channels.

    Defaults:
    - Always saves as a draft (``save_as_draft=True``) unless you explicitly set ``save_as_draft=False``
      after user confirmation or an explicit direct-upload instruction.
    - When ``publish_now`` is omitted: 1 video without ``start_at`` defaults to immediate;
      2+ videos default to scheduled with a 60-minute (1-hour) gap (``interval_minutes=60``).
    - Supports inline metadata, BCP-47 languages, ``auto_subtitles=True`` from clip transcripts,
      and multi-channel routing (``channel_ids`` per item, ``all_channels``, or ``split_evenly``).
    - Set ``preview_only=True`` for a dry-run preview without saving. Confirm saved drafts later
      with ``clipscast_youtube_batch_action(batch_id, "confirm")``.
    """
    confirm_now = not (preview_only or save_as_draft)
    body = _build_youtube_batch_payload(
        items=items,
        channel_ids=channel_ids,
        assignment_mode=assignment_mode,
        scheduling_mode=scheduling_mode,
        publish_now=publish_now,
        start_at=start_at,
        interval_minutes=interval_minutes,
        timezone_name=timezone_name,
        window_start=window_start,
        window_end=window_end,
        max_uploads_per_day=max_uploads_per_day,
        privacy_status=privacy_status,
        category_id=category_id,
        category_name=category_name,
        language=language,
        auto_subtitles=auto_subtitles,
        subtitle_language=subtitle_language,
        tags=tags,
        batch_name=batch_name,
        confirm=confirm_now,
    )
    path = (
        "/api/integrations/youtube/batches/preview"
        if preview_only
        else "/api/integrations/youtube/batches"
    )
    data = await _client().request("POST", path, json_body=body)
    return _json(data)


@mcp.tool(
    name="clipscast_youtube_list_batches",
    annotations={
        "title": "List YouTube Upload Batches",
        "readOnlyHint": True,
        "destructiveHint": False,
        "idempotentHint": True,
        "openWorldHint": True,
    },
)
@tool_errors
async def clipscast_youtube_list_batches(
    limit: Annotated[int, Field(default=20, ge=1, le=100)] = 20,
) -> str:
    """List YouTube publishing batches and their status counts."""
    data = await _client().request("GET", "/api/integrations/youtube/batches", params={"limit": limit})
    return _json(data)


@mcp.tool(
    name="clipscast_youtube_batch_action",
    annotations={
        "title": "Control YouTube Batch",
        "readOnlyHint": False,
        "destructiveHint": False,
        "idempotentHint": False,
        "openWorldHint": True,
    },
)
@tool_errors
async def clipscast_youtube_batch_action(
    batch_id: Annotated[str, Field(description="Batch ID from clipscast_youtube_list_batches or schedule.", min_length=1)],
    action: Annotated[str, Field(description="'confirm' | 'pause' | 'resume' | 'cancel'")],
) -> str:
    """Confirm a draft batch, or pause, resume, or cancel an active YouTube batch."""
    cleaned_action = (action or "").strip().lower()
    if cleaned_action not in {"confirm", "pause", "resume", "cancel"}:
        raise ClipsCastError("action must be confirm, pause, resume, or cancel.")
    data = await _client().request(
        "POST", f"/api/integrations/youtube/batches/{batch_id.strip()}/{cleaned_action}"
    )
    return _json(data)


@mcp.tool(
    name="clipscast_youtube_list_items",
    annotations={
        "title": "List YouTube Publication Queue Items",
        "readOnlyHint": True,
        "destructiveHint": False,
        "idempotentHint": True,
        "openWorldHint": True,
    },
)
@tool_errors
async def clipscast_youtube_list_items(
    batch_id: str = "",
    social_account_id: str = "",
    status_group: str = "",
    limit: Annotated[int, Field(default=100, ge=1, le=200)] = 100,
) -> str:
    """List individual YouTube publication items filtered by batch, channel, or ``status_group`` ('queue'|'scheduled'|'history'|'failed')."""
    params: dict[str, Any] = {"limit": limit}
    if batch_id.strip():
        params["batch_id"] = batch_id.strip()
    if social_account_id.strip():
        params["social_account_id"] = social_account_id.strip()
    if status_group.strip():
        params["status_group"] = status_group.strip().lower()
    data = await _client().request("GET", "/api/integrations/youtube/items", params=params)
    return _json(data)


@mcp.tool(
    name="clipscast_youtube_update_item",
    annotations={
        "title": "Edit YouTube Publication Item",
        "readOnlyHint": False,
        "destructiveHint": False,
        "idempotentHint": False,
        "openWorldHint": True,
    },
)
@tool_errors
async def clipscast_youtube_update_item(
    item_id: Annotated[str, Field(description="Publication item ID.", min_length=1)],
    title: Optional[str] = None,
    description: Optional[str] = None,
    tags: Optional[list[str]] = None,
    category_id: Optional[str] = None,
    category_name: Optional[str] = None,
    language: Optional[str] = None,
    privacy_status: Optional[str] = None,
    scheduled_at: Optional[str] = None,
    subtitle_content: Optional[str] = None,
    subtitle_language: Optional[str] = None,
    subtitle_name: Optional[str] = None,
) -> str:
    """Update metadata, genre/category, language, schedule time, or SRT/VTT subtitles for a queued/draft YouTube item."""
    patch: dict[str, Any] = {}
    for key, val in (
        ("title", title),
        ("description", description),
        ("category_id", category_id),
        ("category_name", category_name),
        ("language", language),
        ("privacy_status", privacy_status),
        ("scheduled_at", scheduled_at),
        ("subtitle_content", subtitle_content),
        ("subtitle_language", subtitle_language),
        ("subtitle_name", subtitle_name),
    ):
        if val is not None:
            patch[key] = val
    if tags is not None:
        patch["tags"] = tags
    if not patch:
        raise ClipsCastError("Provide at least one field to update.")
    data = await _client().request(
        "PATCH", f"/api/integrations/youtube/items/{item_id.strip()}", json_body=patch
    )
    return _json(data)


@mcp.tool(
    name="clipscast_youtube_item_action",
    annotations={
        "title": "Control YouTube Publication Item",
        "readOnlyHint": False,
        "destructiveHint": False,
        "idempotentHint": False,
        "openWorldHint": True,
    },
)
@tool_errors
async def clipscast_youtube_item_action(
    item_id: Annotated[str, Field(description="Publication item ID.", min_length=1)],
    action: Annotated[str, Field(description="'retry' | 'pause' | 'resume' | 'cancel' | 'delete'")],
) -> str:
    """Retry a failed upload, pause/resume/cancel a queued upload, or delete a draft/failed item."""
    cleaned_action = (action or "").strip().lower()
    if cleaned_action == "delete":
        data = await _client().request("DELETE", f"/api/integrations/youtube/items/{item_id.strip()}")
        return _json(data)
    if cleaned_action not in {"retry", "pause", "resume", "cancel"}:
        raise ClipsCastError("action must be retry, pause, resume, cancel, or delete.")
    data = await _client().request(
        "POST", f"/api/integrations/youtube/items/{item_id.strip()}/{cleaned_action}"
    )
    return _json(data)


@mcp.prompt(
    name="clip_and_publish_by_genre",
    description="Guide Claude to clip multiple YouTube links in parallel (or sub-agents) and batch-publish clips grouped by YouTube genre/category.",
)
def clip_and_publish_by_genre(
    video_urls: str = "",
    genres_or_notes: str = "",
) -> str:
    """Return a step-by-step orchestration prompt for multi-link clipping + genre-grouped YouTube batch upload."""
    return (
        "Orchestrate an end-to-end Clips-Cast-YT pipeline for these videos:\n"
        f"Videos: {video_urls or '(ask the user or use the links provided)'}\n"
        f"Notes / Genres: {genres_or_notes or '(infer genre per video from title/context and match to YouTube categories)'}\n\n"
        "Steps:\n"
        "1. Call `clipscast_youtube_list_channels` and `clipscast_youtube_list_categories` in parallel to see available channels, languages, and exact YouTube category IDs (e.g. 20=Gaming, 22=People & Blogs, 28=Science & Technology). If the user asks to find trending/popular/most-viewed videos in a niche instead of providing URLs, also call `clipscast_youtube_discover_trends(category_id=..., query=..., region_code=...)` and pick top video URLs from the results.\n"
        "2. For the provided or discovered video URLs (or local files via `clipscast_upload_video`), start parallel clipping pipelines with `clipscast_create_clip_tasks_batch` (or parallel sub-agents calling `clipscast_create_clip_task`), passing the matched `youtube_category_id`, `youtube_category_name`, and `youtube_language` on each video.\n"
        "3. Wait for all tasks with `clipscast_wait_for_tasks` until completed.\n"
        "4. Review generated clip hook titles, virality scores, and transcripts; keep pipeline titles, write punchy SEO descriptions and tags, set paid promotion=No and synthetic/AI content=No, and enable `auto_subtitles=True` (if channel `can_upload_captions` is true).\n"
        "5. FIRST call `clipscast_youtube_schedule_batch(..., preview_only=True)` to stage and inspect the exact channel assignments, subtitles, titles, descriptions, compliance flags, and timestamps. Present the summary to the user and WAIT for their explicit confirmation, then call `clipscast_youtube_schedule_batch(..., preview_only=False)` to publish/schedule on YouTube (confirming quota with `clipscast_youtube_quota`)."
    )


def main() -> None:
    """Console-script entry point."""
    if SETTINGS.mcp_transport == "stdio":
        mcp.run(transport="stdio")
        return

    import uvicorn

    uvicorn.run(
        build_app(),
        host=SETTINGS.mcp_host,
        port=SETTINGS.mcp_port,
        log_level=mcp.settings.log_level.lower(),
    )


if __name__ == "__main__":
    main()
