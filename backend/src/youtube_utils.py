"""
Utility functions for YouTube-related operations.
Optimized for free yt-dlp downloads with optional Apify fallback.
"""

import asyncio
from datetime import datetime
import logging
import math
import json
import random
import uuid
import re
import time
from pathlib import Path
from typing import Any, Dict, List, Optional
from urllib.parse import parse_qs, urlparse

import requests
import yt_dlp

from .apify_youtube_downloader import ApifyDownloadError, download_video_via_apify
from .config import get_config
from .download_progress import (
    DownloadRecovery,
    classify_download_error,
    make_ytdlp_progress_hook,
    report_download_recovery,
)
from .media.ffmpeg import ffprobe_video_size
from .workers.resources import check_disk_space
from .youtube_proxy import (
    YOUTUBE_DOWNLOAD_PROVIDER_YTDLP_PROXY,
    ByteBudget,
    DownloadBudgetExceeded,
    base_proxy_params,
    download_full_with_proxy,
    extract_video_info_with_proxy,
    extract_video_info,
    YouTubeDownloadError,
    YouTubeGeoRestrictedError,
    is_geo_restricted_error,
    log_youtube_attempt,
    proxy_configured,
    public_download_error,
    redact_secrets,
    video_format_selector,
)
from .rapidapi_youtube_downloader import RapidAPIDownloadError, download_video_via_rapidapi

logger = logging.getLogger(__name__)

YOUTUBE_METADATA_PROVIDER_YTDLP = "yt_dlp"
YOUTUBE_METADATA_PROVIDER_DATA_API = "youtube_data_api"
YOUTUBE_DOWNLOAD_PROVIDER_YTDLP = "yt_dlp"
YOUTUBE_DOWNLOAD_PROVIDER_APIFY = "apify"
YOUTUBE_DOWNLOAD_PROVIDER_RAPIDAPI = "rapidapi"
YOUTUBE_DATA_API_URL = "https://www.googleapis.com/youtube/v3/videos"


class YouTubeDownloader:
    """Enhanced YouTube downloader with optimized settings."""

    def __init__(self):
        self.temp_dir = Path(get_config().temp_dir)
        self.temp_dir.mkdir(parents=True, exist_ok=True)

    def get_optimal_download_options(
        self,
        video_id: str,
        max_height: Optional[int] = None,
        *,
        task_id: Optional[str] = None,
        retry_count: int = 0,
        attach_progress_hook: bool = True,
    ) -> Dict[str, Any]:
        """Get optimal yt-dlp options for high-quality, resumable downloads.

        ``max_height`` caps the video height for plans with a lower output
        resolution, falling back to the best stream if nothing fits. Keeps
        ``.part`` partial files intact and enables ``continuedl`` so worker
        restarts and transient retries resume rather than restarting from 0.
        """
        output_path = self.temp_dir / f"{video_id}.%(ext)s"
        effective_height = max_height if (max_height and max_height > 0) else getattr(
            get_config(), "youtube_max_height", 1080
        )

        opts: Dict[str, Any] = {
            "outtmpl": str(output_path),
            # Cap at 1080p (or configured max height). Vertical clips are
            # 1080x1920, and a 4K source multiplies bandwidth and SSD writes
            # without improving the export.
            "format": video_format_selector(max_height),
            "format_sort": ["res", "fps"],
            "merge_output_format": "mp4",
            "writesubtitles": False,
            "writeautomaticsub": False,
            "noplaylist": True,
            "overwrites": False,
            "continuedl": True,
            "nopart": False,
            # Optimized for speed and reliability
            "socket_timeout": 30,
            "retries": 6,
            "fragment_retries": 6,
            "http_chunk_size": 10485760,  # 10MB chunks
            # Quiet operation - only errors/warnings
            "quiet": True,
            "no_warnings": False,  # Show warnings but not info
            "ignoreerrors": False,
            # Enhanced headers to avoid 403 errors
            "http_headers": {
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
                "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
                "Accept-Language": "en-US,en;q=0.9",
                "Accept-Encoding": "gzip, deflate",
                "Connection": "keep-alive",
            },
            # Metadata extraction
            "extract_flat": False,
            "writeinfojson": False,
            # Additional bypass options
            "nocheckcertificate": True,
            "prefer_insecure": False,
            "age_limit": None,
        }
        if attach_progress_hook:
            opts["progress_hooks"] = [
                make_ytdlp_progress_hook(
                    quality=f"{effective_height}p" if effective_height else None,
                    retry_count=retry_count,
                )
            ]

        return opts


def _build_info_options(task_id: Optional[str] = None) -> Dict[str, Any]:
    ydl_opts = {
        "quiet": True,
        "no_warnings": True,
        "extractaudio": False,
        "skip_download": True,
        # A watch?v=X&list=Y link otherwise resolves to the whole playlist,
        # which has no duration and can take minutes to walk.
        "noplaylist": True,
        "socket_timeout": 30,
        "http_headers": {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            "Accept-Language": "en-US,en;q=0.9",
            "Connection": "keep-alive",
        },
        "nocheckcertificate": True,
    }
    if proxy_configured():
        # Metadata must leave through the same proxy as the media, or YouTube
        # bot-checks the server IP before a download starts. No player client
        # is pinned; yt-dlp keeps its defaults.
        ydl_opts.update(base_proxy_params(task_id))
        ydl_opts["skip_download"] = True
        ydl_opts["quiet"] = True
    return ydl_opts


def _empty_video_info(video_id: Optional[str] = None) -> Dict[str, Any]:
    return {
        "id": video_id,
        "title": None,
        "description": "",
        "duration": None,
        "uploader": None,
        "upload_date": None,
        "view_count": None,
        "like_count": None,
        "thumbnail": None,
        "format_id": None,
        "resolution": None,
        "fps": None,
        "filesize": None,
        "age_restricted": False,
        "live_status": None,
    }


def has_verified_duration(video_info: Optional[Dict[str, Any]]) -> bool:
    """A finite, positive length. Live and upcoming streams report 0 (P0D)."""
    duration = (video_info or {}).get("duration")
    return (
        not isinstance(duration, bool)
        and isinstance(duration, (int, float))
        and math.isfinite(duration)
        and duration > 0
    )


def _parse_iso8601_duration_to_seconds(value: str) -> int:
    match = re.fullmatch(
        r"P(?:(?P<days>\d+)D)?(?:T(?:(?P<hours>\d+)H)?(?:(?P<minutes>\d+)M)?(?:(?P<seconds>\d+)S)?)?",
        value or "",
    )
    if not match:
        raise ValueError(f"Unsupported ISO 8601 duration: {value}")

    days = int(match.group("days") or 0)
    hours = int(match.group("hours") or 0)
    minutes = int(match.group("minutes") or 0)
    seconds = int(match.group("seconds") or 0)
    return (((days * 24) + hours) * 60 + minutes) * 60 + seconds


def _pick_best_thumbnail(thumbnails: Optional[Dict[str, Any]]) -> Optional[str]:
    if not thumbnails:
        return None

    for key in ("maxres", "standard", "high", "medium", "default"):
        candidate = thumbnails.get(key)
        if isinstance(candidate, dict) and candidate.get("url"):
            return candidate["url"]

    for candidate in thumbnails.values():
        if isinstance(candidate, dict) and candidate.get("url"):
            return candidate["url"]

    return None


def _normalize_upload_date(published_at: Optional[str]) -> Optional[str]:
    if not published_at:
        return None

    try:
        return (
            datetime.fromisoformat(published_at.replace("Z", "+00:00"))
            .strftime("%Y%m%d")
        )
    except ValueError:
        logger.warning("Could not parse YouTube publishedAt value: %s", published_at)
        return None


def _parse_optional_int(value: Any) -> Optional[int]:
    if value is None or value == "":
        return None
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def _get_local_video_dimensions(path: Path) -> tuple[int, int]:
    """Displayed width/height of a local file, or (0, 0) if it cannot be read.

    Download ranking only uses this to compare candidates. A probe failure
    leaves the file eligible by size instead of failing the download.
    """
    try:
        return ffprobe_video_size(path)
    except Exception:
        return (0, 0)


def _download_meta_path(temp_dir: Path, video_id: str) -> Path:
    return temp_dir / f".{video_id}.download.meta.json"


def _write_download_meta(
    temp_dir: Path,
    video_id: str,
    *,
    quality: Optional[str],
    url: str,
    task_id: Optional[str] = None,
) -> None:
    payload = {
        "video_id": video_id,
        "quality": str(quality) if quality else None,
        "format_selector": video_format_selector(int(quality) if quality else None),
        "url": url,
        "task_id": task_id,
        "updated_at": time.time(),
    }
    target = _download_meta_path(temp_dir, video_id)
    temporary = target.with_name(f".{target.name}.{uuid.uuid4().hex}.tmp")
    try:
        temporary.write_text(json.dumps(payload), encoding="utf-8")
        temporary.replace(target)
    except OSError as exc:
        logger.debug("Could not write download resume metadata for %s: %s", video_id, exc)
    finally:
        temporary.unlink(missing_ok=True)


def _prepare_resumable_download(
    temp_dir: Path,
    video_id: str,
    *,
    quality: Optional[str],
) -> bool:
    """Inspect existing download files & partials; keep compatible partials for resume.

    Returns True when a reusable ``.part`` partial matching the format exists.
    Only removes stale partials whose requested format/quality changed or whose
    file size is zero.
    """
    selector = video_format_selector(int(quality) if quality else None)
    meta_path = _download_meta_path(temp_dir, video_id)
    existing_selector: Optional[str] = None
    if meta_path.exists():
        try:
            meta = json.loads(meta_path.read_text(encoding="utf-8"))
            if isinstance(meta, dict):
                existing_selector = meta.get("format_selector")
        except (OSError, ValueError):
            existing_selector = None

    part_files = [
        p for p in temp_dir.glob(f"{video_id}*.part*") if p.is_file()
    ]
    if existing_selector and existing_selector != selector and part_files:
        logger.info(
            "Requested format changed for %s; resetting incompatible partial files",
            video_id,
        )
        for part in part_files:
            part.unlink(missing_ok=True)
        meta_path.unlink(missing_ok=True)
        return False

    resumed = False
    for part in part_files:
        try:
            if part.stat().st_size <= 0:
                part.unlink(missing_ok=True)
            else:
                resumed = True
        except OSError:
            pass
    return resumed


def _clear_download_artifacts(temp_dir: Path, video_id: str) -> None:
    _download_meta_path(temp_dir, video_id).unlink(missing_ok=True)
    for part in temp_dir.glob(f"{video_id}*.part*"):
        if part.is_file():
            part.unlink(missing_ok=True)


def _remove_cached_downloads(temp_dir: Path, video_id: str) -> None:
    cached_files = [
        file_path
        for file_path in temp_dir.glob(f"{video_id}.*")
        if file_path.is_file()
        and file_path.suffix.lower() in [".mp4", ".mkv", ".webm", ".mov", ".m4v"]
    ]
    if not cached_files:
        return

    logger.info(
        "Refreshing download for %s (found %s cached file(s))",
        video_id,
        len(cached_files),
    )
    for cached_file in cached_files:
        try:
            cached_file.unlink()
        except Exception as exc:
            logger.warning("Failed to remove stale cache file %s: %s", cached_file, exc)


from .youtube_ids import get_youtube_video_id  # noqa: F401 - re-exported for existing callers


def canonical_youtube_url(url: str) -> Optional[str]:
    """``https://www.youtube.com/watch?v=ID`` for any supported YouTube link, else None."""
    video_id = get_youtube_video_id(url)
    return f"https://www.youtube.com/watch?v={video_id}" if video_id else None


def validate_youtube_url(url: str) -> bool:
    """Validate if URL is a proper YouTube URL."""
    video_id = get_youtube_video_id(url)
    return video_id is not None


# The Data API's liveBroadcastContent, as yt-dlp's live_status. "none" is a finished
# video or a past broadcast; the API has no word for "ended, still processing".
_DATA_API_LIVE_STATUS = {"live": "is_live", "upcoming": "is_upcoming"}


def _ytdlp_live_status(info: Dict[str, Any]) -> Optional[str]:
    status = info.get("live_status")
    if isinstance(status, str) and status:
        return status
    return "is_live" if info.get("is_live") is True else None


def _estimate_format_size(fmt: Dict[str, Any], duration: Any) -> tuple[Optional[int], str]:
    exact = _parse_optional_int(fmt.get("filesize"))
    if exact and exact > 0:
        return exact, "exact"
    approx = _parse_optional_int(fmt.get("filesize_approx"))
    if approx and approx > 0:
        return approx, "approx"
    tbr = fmt.get("tbr")
    if isinstance(tbr, (int, float)) and tbr > 0 and isinstance(duration, (int, float)) and duration > 0:
        # tbr is kilobits/sec -> bytes = (tbr * 1000 / 8) * duration
        est = int((float(tbr) * 125.0) * float(duration))
        if est > 0:
            return est, "bitrate_estimate"
    return None, "unknown"


def summarize_ytdlp_preflight(
    info: Dict[str, Any],
    *,
    target_height: Optional[int] = None,
) -> Dict[str, Any]:
    """Extract honest, detailed preflight fields (size, streams, formats) from yt-dlp info."""
    duration = info.get("duration")
    raw_formats = info.get("formats") if isinstance(info.get("formats"), list) else []
    max_height = target_height or getattr(get_config(), "youtube_max_height", 1080) or 1080

    has_video_stream = bool(info.get("vcodec") and info.get("vcodec") != "none")
    has_audio_stream = bool(info.get("acodec") and info.get("acodec") != "none")
    summaries: List[Dict[str, Any]] = []
    video_candidates: List[tuple[int, Optional[int], str, Dict[str, Any]]] = []
    audio_candidates: List[tuple[float, Optional[int], str]] = []

    for fmt in raw_formats:
        if not isinstance(fmt, dict):
            continue
        vcodec = fmt.get("vcodec")
        acodec = fmt.get("acodec")
        has_v = bool(vcodec and vcodec != "none")
        has_a = bool(acodec and acodec != "none")
        has_video_stream = has_video_stream or has_v
        has_audio_stream = has_audio_stream or has_a
        size_bytes, size_source = _estimate_format_size(fmt, duration)
        height = _parse_optional_int(fmt.get("height"))
        fps = fmt.get("fps")
        if has_v and height:
            video_candidates.append((height, size_bytes, size_source, fmt))
            if len(summaries) < 12:
                summaries.append({
                    "format_id": fmt.get("format_id"),
                    "resolution": fmt.get("resolution") or (f"{fmt.get('width')}x{height}" if fmt.get("width") else f"{height}p"),
                    "height": height,
                    "fps": fps,
                    "ext": fmt.get("ext"),
                    "filesize_bytes": size_bytes,
                    "size_is_estimated": size_source != "exact",
                    "size_source": size_source,
                    "has_audio": has_a,
                    "has_video": has_v,
                })
        elif has_a and not has_v:
            abr = float(fmt.get("abr") or fmt.get("tbr") or 0.0)
            audio_candidates.append((abr, size_bytes, size_source))

    # Deduplicate format summaries by resolution keeping highest fps/mp4 preference.
    by_height: Dict[int, Dict[str, Any]] = {}
    for entry in summaries:
        h = int(entry["height"])
        prev = by_height.get(h)
        if prev is None or (entry.get("ext") == "mp4" and prev.get("ext") != "mp4"):
            by_height[h] = entry
    deduped_formats = sorted(by_height.values(), key=lambda x: int(x.get("height") or 0), reverse=True)[:6]

    # Pick estimated size for the target height (<= max_height preferred, else lowest available).
    estimated_size_bytes: Optional[int] = _parse_optional_int(info.get("filesize"))
    size_source = "exact" if estimated_size_bytes else "unknown"
    selected_fmt: Optional[Dict[str, Any]] = None
    if video_candidates:
        eligible = [c for c in video_candidates if c[0] <= max_height]
        chosen = max(eligible, key=lambda c: (c[0], 1 if c[3].get("ext") == "mp4" else 0, c[3].get("tbr") or 0)) if eligible else min(video_candidates, key=lambda c: c[0])
        selected_fmt = chosen[3]
        v_size, v_src = chosen[1], chosen[2]
        a_has = bool(selected_fmt.get("acodec") and selected_fmt.get("acodec") != "none")
        best_audio = max(audio_candidates, key=lambda a: a[0], default=None) if (not a_has and audio_candidates) else None
        if v_size:
            if a_has:
                estimated_size_bytes = v_size
                size_source = v_src
            elif best_audio and best_audio[1]:
                estimated_size_bytes = v_size + best_audio[1]
                size_source = "exact" if (v_src == "exact" and best_audio[2] == "exact") else (
                    "approx" if ("approx" in {v_src, best_audio[2]} or (v_src == "exact" or best_audio[2] == "exact")) else "bitrate_estimate"
                )
            else:
                estimated_size_bytes = v_size
                size_source = "approx" if v_src == "exact" else v_src

    if not estimated_size_bytes:
        approx_top = _parse_optional_int(info.get("filesize_approx"))
        if approx_top and approx_top > 0:
            estimated_size_bytes = approx_top
            size_source = "approx"
        else:
            top_size, top_src = _estimate_format_size(info, duration)
            if top_size:
                estimated_size_bytes = top_size
                size_source = top_src

    live_status = _ytdlp_live_status(info)
    return {
        "source_url": info.get("webpage_url") or info.get("original_url"),
        "channel": info.get("channel") or info.get("uploader"),
        "estimated_size_bytes": estimated_size_bytes,
        "filesize_approx": _parse_optional_int(info.get("filesize_approx")),
        "size_is_estimated": size_source != "exact",
        "size_source": size_source,
        "has_video": has_video_stream if raw_formats or info.get("vcodec") else True,
        "has_audio": has_audio_stream if raw_formats or info.get("acodec") else True,
        "accessible": info.get("availability") not in {"private", "needs_auth", "subscriber_only"},
        "is_live": live_status in {"is_live", "is_upcoming"},
        "formats": deduped_formats,
        "resolution": info.get("resolution") or (selected_fmt or {}).get("resolution"),
        "fps": info.get("fps") or (selected_fmt or {}).get("fps"),
    }


def _fetch_video_info_with_ytdlp(
    url: str, task_id: Optional[str] = None, *,
    budget: Optional[ByteBudget] = None, deadline: Optional[float] = None,
) -> Dict[str, Any]:
    video_id = get_youtube_video_id(url)
    if not video_id:
        raise ValueError(f"Invalid YouTube URL: {url}")

    if proxy_configured():
        # Duration preflight must recover regions too, including self-hosted
        # deployments without the independent YouTube Data API configured.
        info = extract_video_info_with_proxy(
            url, video_id, task_id=task_id, budget=budget, deadline=deadline,
        )
    else:
        ydl_opts = _build_info_options(task_id)
        if deadline is not None:
            ydl_opts["_youtube_deadline"] = deadline
            info = extract_video_info(url, ydl_opts)
        else:
            with yt_dlp.YoutubeDL(ydl_opts) as ydl:
                info = ydl.extract_info(url, download=False)

    preflight = summarize_ytdlp_preflight(info)
    return {
        "id": info.get("id"),
        "title": info.get("title"),
        "description": info.get("description", ""),
        "duration": info.get("duration"),
        "uploader": info.get("uploader") or info.get("channel"),
        "channel": preflight["channel"],
        "source_url": preflight["source_url"] or url,
        "upload_date": info.get("upload_date"),
        "view_count": info.get("view_count"),
        "like_count": info.get("like_count"),
        "thumbnail": info.get("thumbnail"),
        "format_id": info.get("format_id"),
        "resolution": preflight["resolution"],
        "fps": preflight["fps"],
        "filesize": info.get("filesize"),
        "filesize_approx": preflight["filesize_approx"],
        "estimated_size_bytes": preflight["estimated_size_bytes"],
        "size_is_estimated": preflight["size_is_estimated"],
        "size_source": preflight["size_source"],
        "has_video": preflight["has_video"],
        "has_audio": preflight["has_audio"],
        "accessible": preflight["accessible"],
        "is_live": preflight["is_live"],
        "formats": preflight["formats"],
        "age_restricted": (_parse_optional_int(info.get("age_limit")) or 0) >= 18,
        "live_status": _ytdlp_live_status(info),
    }


def _fetch_video_info_with_youtube_data_api(
    url: str, *, deadline: Optional[float] = None,
) -> Dict[str, Any]:
    video_id = get_youtube_video_id(url)
    if not video_id:
        raise ValueError(f"Invalid YouTube URL: {url}")

    config = get_config()
    api_key = config.resolve_youtube_data_api_key()
    if not api_key:
        raise ValueError("Missing YOUTUBE_DATA_API_KEY and GOOGLE_API_KEY")

    timeout = (10, 30)
    if deadline is not None:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError("YouTube metadata deadline exceeded")
        # Divide the remaining allowance between connection and read-idle
        # timeouts. Check elapsed time too; these are not total wall-clock limits.
        timeout = (min(10, remaining / 2), min(30, remaining / 2))
    response = requests.get(
        YOUTUBE_DATA_API_URL,
        params={
            "part": "snippet,contentDetails,statistics",
            "id": video_id,
            "key": api_key,
            "fields": (
                "items(id,"
                "snippet(title,description,channelTitle,publishedAt,liveBroadcastContent,"
                "thumbnails(default(url),medium(url),high(url),standard(url),maxres(url))),"
                "contentDetails(duration,contentRating(ytRating)),"
                "statistics(viewCount,likeCount))"
            ),
        },
        timeout=timeout,
    )
    response.raise_for_status()
    payload = response.json()
    if deadline is not None and time.monotonic() >= deadline:
        raise TimeoutError("YouTube metadata deadline exceeded")
    items = payload.get("items") or []
    if not items:
        raise ValueError(f"No YouTube Data API results for video {video_id}")

    item = items[0]
    snippet = item.get("snippet") or {}
    content_details = item.get("contentDetails") or {}
    raw_duration = content_details.get("duration")
    yt_rating = (content_details.get("contentRating") or {}).get("ytRating")
    statistics = item.get("statistics") or {}
    normalized = _empty_video_info(item.get("id") or video_id)
    normalized.update(
        {
            "title": snippet.get("title"),
            "description": snippet.get("description", ""),
            "duration": _parse_iso8601_duration_to_seconds(raw_duration) if raw_duration is not None else None,
            "uploader": snippet.get("channelTitle"),
            "upload_date": _normalize_upload_date(snippet.get("publishedAt")),
            "view_count": _parse_optional_int(statistics.get("viewCount")),
            "like_count": _parse_optional_int(statistics.get("likeCount")),
            "thumbnail": _pick_best_thumbnail(snippet.get("thumbnails")),
            "age_restricted": yt_rating == "ytAgeRestricted",
            "live_status": _DATA_API_LIVE_STATUS.get(str(snippet.get("liveBroadcastContent") or "").lower()),
        }
    )
    return normalized


def fetch_video_info(url: str) -> Optional[Dict[str, Any]]:
    """
    Backward-compatible metadata lookup entrypoint.
    """
    return get_youtube_video_info(url)


async def async_get_youtube_video_info(
    url: str,
    task_id: Optional[str] = None,
    *,
    budget: Optional[ByteBudget] = None,
    deadline: Optional[float] = None,
) -> Optional[Dict[str, Any]]:
    if deadline is None:
        deadline = time.monotonic() + get_config().youtube_preflight_timeout_seconds
    return await asyncio.to_thread(
        get_youtube_video_info, url, task_id, budget=budget, deadline=deadline,
    )


def get_youtube_video_info(
    url: str,
    task_id: Optional[str] = None,
    *,
    errors: Optional[list[str]] = None,
    budget: Optional[ByteBudget] = None,
    deadline: Optional[float] = None,
) -> Optional[Dict[str, Any]]:
    video_id = get_youtube_video_id(url)
    if not video_id:
        logger.error("Invalid YouTube URL: %s", url)
        return None

    config = get_config()
    primary_provider = config.youtube_metadata_provider
    secondary_provider = (
        YOUTUBE_METADATA_PROVIDER_DATA_API
        if primary_provider == YOUTUBE_METADATA_PROVIDER_YTDLP
        else YOUTUBE_METADATA_PROVIDER_YTDLP
    )
    providers = [primary_provider, secondary_provider]
    last_error: Optional[Exception] = None
    geo_error: Optional[Exception] = None
    # A result without a usable length. The other provider gets one try
    # (same deadline) before this is returned and the caller fails closed.
    incomplete: Optional[Dict[str, Any]] = None

    for index, provider in enumerate(providers):
        try:
            options = {}
            if deadline is not None:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError("YouTube metadata deadline exceeded")
                usable_providers = sum(
                    candidate != YOUTUBE_METADATA_PROVIDER_DATA_API
                    or bool(config.resolve_youtube_data_api_key())
                    for candidate in providers[index:]
                )
                options["deadline"] = time.monotonic() + remaining / max(1, usable_providers)
            if provider == YOUTUBE_METADATA_PROVIDER_DATA_API:
                video_info = _fetch_video_info_with_youtube_data_api(url, **options)
            else:
                if budget is not None:
                    options["budget"] = budget
                video_info = (
                    _fetch_video_info_with_ytdlp(url, task_id, **options)
                    if task_id
                    else _fetch_video_info_with_ytdlp(url, **options)
                )

            if not has_verified_duration(video_info):
                logger.warning(
                    "YouTube metadata provider %s returned no duration for %s",
                    provider,
                    video_id,
                )
                # Keep the answer that says why there's no length (live, upcoming).
                if not incomplete or (not incomplete.get("live_status") and (video_info or {}).get("live_status")):
                    incomplete = video_info
                continue
            if index == 0:
                logger.info(
                    "Fetched YouTube metadata for %s using primary provider %s",
                    video_id,
                    provider,
                )
            else:
                logger.info(
                    "Fetched YouTube metadata for %s using fallback provider %s",
                    video_id,
                    provider,
                )
            return video_info
        except Exception as exc:
            last_error = exc
            if is_geo_restricted_error(exc):
                geo_error = exc
            if index == 0:
                logger.warning(
                    "Primary YouTube metadata provider %s failed for %s: %s. Trying %s.",
                    provider,
                    video_id,
                    exc,
                    secondary_provider,
                )
            else:
                logger.warning(
                    "Fallback YouTube metadata provider %s failed for %s: %s",
                    provider,
                    video_id,
                    exc,
                )

    if incomplete is not None and geo_error is None:
        return incomplete
    if last_error:
        logger.warning("YouTube video info fetch failed for %s: %s", video_id, last_error)
        if errors is not None:
            errors.append(public_download_error(last_error))
    if deadline is not None and time.monotonic() >= deadline:
        raise TimeoutError("YouTube metadata deadline exceeded") from last_error
    if geo_error is not None:
        raise YouTubeGeoRestrictedError() from geo_error
    return None


def get_youtube_video_title(
    url: str,
) -> Optional[str]:
    """
    Get the title of a YouTube video from a URL.
    Enhanced with better error handling and validation.
    """
    video_info = get_youtube_video_info(url)
    return video_info.get("title") if video_info else None


async def async_get_youtube_video_title(url: str) -> Optional[str]:
    video_info = await async_get_youtube_video_info(url)
    return video_info.get("title") if video_info else None


APIFY_LONG_VIDEO_MAX_QUALITY = "1080"


def _resolve_apify_quality(url: str, requested: Optional[str] = None) -> str:
    """Pick the Apify quality: the plan's cap when lower than the default, and
    at most 1080p for long videos so the run finishes before its timeout."""
    config = get_config()
    quality = config.apify_youtube_default_quality
    if requested and int(requested) < int(quality):
        quality = requested
    if int(quality) <= int(APIFY_LONG_VIDEO_MAX_QUALITY):
        return quality

    try:
        video_info = get_youtube_video_info(url)
    except Exception as exc:
        logger.warning("Could not fetch duration for Apify quality cap: %s", exc)
        video_info = None

    duration = (video_info or {}).get("duration") or 0
    if duration > config.apify_long_video_seconds:
        logger.info(
            "Video is %ss long; capping Apify quality at %sp instead of %sp",
            duration,
            APIFY_LONG_VIDEO_MAX_QUALITY,
            quality,
        )
        return APIFY_LONG_VIDEO_MAX_QUALITY
    return quality


def download_youtube_video_with_apify(
    url: str,
    video_id: str,
    quality: Optional[str] = None,
) -> Path:
    config = get_config()
    downloader = YouTubeDownloader()
    quality = _resolve_apify_quality(url, quality)
    logger.info(
        "Attempting Apify YouTube download for %s with quality %s",
        video_id,
        quality,
    )
    return download_video_via_apify(
        url=url,
        video_id=video_id,
        temp_dir=downloader.temp_dir,
        api_token=config.apify_api_token,
        quality=quality,
    )


def _download_youtube_video_with_ytdlp(
    url: str,
    max_retries: int = 3,
    task_id: Optional[str] = None,
    quality: Optional[str] = None,
) -> Optional[Path]:
    """
    Download YouTube video with optimized settings and retry logic.
    Returns the path to the downloaded file, or None if download fails.
    """
    logger.info(f"Starting YouTube download: {url}")

    video_id = get_youtube_video_id(url)
    if not video_id:
        logger.error(f"Could not extract video ID from URL: {url}")
        return None

    downloader = YouTubeDownloader()
    # This is the independent datacenter fallback. yt-dlp extracts metadata
    # during download; a separate proxied lookup must not gate this route.

    last_error: Optional[str] = None
    _prepare_resumable_download(downloader.temp_dir, video_id, quality=quality)
    _write_download_meta(downloader.temp_dir, video_id, quality=quality, url=url, task_id=task_id)

    for attempt in range(max_retries):
        try:
            logger.info("Download attempt %s/%s", attempt + 1, max_retries)

            ydl_opts = downloader.get_optimal_download_options(
                video_id,
                int(quality) if quality else None,
                task_id=task_id,
                retry_count=attempt,
            )

            with yt_dlp.YoutubeDL(ydl_opts) as ydl:
                ydl.download([url])

            logger.info(f"Searching for downloaded file: {video_id}.*")
            downloaded_files = [
                file_path
                for file_path in downloader.temp_dir.glob(f"{video_id}.*")
                if file_path.is_file()
                and file_path.suffix.lower() in [".mp4", ".mkv", ".webm"]
            ]
            if downloaded_files:
                ranked_files = []
                for candidate in downloaded_files:
                    width, height = _get_local_video_dimensions(candidate)
                    ranked_files.append(
                        (
                            height,
                            width,
                            candidate.stat().st_size,
                            candidate,
                        )
                    )
                ranked_files.sort(reverse=True)
                best_downloaded_file = ranked_files[0][3]
                file_size = best_downloaded_file.stat().st_size
                width, height = _get_local_video_dimensions(best_downloaded_file)
                _clear_download_artifacts(downloader.temp_dir, video_id)
                logger.info(
                    f"Download successful: {best_downloaded_file.name} ({file_size // 1024 // 1024}MB, {width}x{height})"
                )
                return best_downloaded_file

            logger.warning("No video file found after download attempt %s", attempt + 1)

        except yt_dlp.utils.DownloadError as e:
            # Retrying the same datacenter cannot change a country restriction.
            # Let independent download providers try their own regions instead.
            if is_geo_restricted_error(e):
                raise YouTubeGeoRestrictedError() from e
            last_error = str(e)
            error_kind = classify_download_error(last_error)
            logger.warning("Download attempt %s failed (%s): %s", attempt + 1, error_kind, e)
            if error_kind == "permanent":
                # Keep nothing broken on permanent failures, do not waste retries.
                _clear_download_artifacts(downloader.temp_dir, video_id)
                raise YouTubeDownloadError(public_download_error(last_error)) from e
            if attempt < max_retries - 1:
                report_download_recovery(DownloadRecovery.CONNECTION)
                wait_time = (2**attempt) + random.uniform(0.1, 0.75)
                logger.info("Resuming download after %.2fs backoff...", wait_time)
                time.sleep(wait_time)
            else:
                logger.error("All download attempts failed")

        except Exception as e:
            if is_geo_restricted_error(e):
                raise YouTubeGeoRestrictedError() from e
            last_error = str(e)
            error_kind = classify_download_error(last_error)
            logger.error(
                "Unexpected error during download attempt %s (%s): %s",
                attempt + 1,
                error_kind,
                e,
            )
            if error_kind == "permanent":
                _clear_download_artifacts(downloader.temp_dir, video_id)
                raise YouTubeDownloadError(public_download_error(last_error)) from e
            if attempt < max_retries - 1:
                report_download_recovery(DownloadRecovery.CONNECTION)
                wait_time = (2**attempt) + random.uniform(0.1, 0.75)
                logger.info("Retrying download after %.2fs backoff...", wait_time)
                time.sleep(wait_time)
            else:
                logger.error("All download attempts failed")

    if last_error:
        logger.error("All download attempts failed for %s: %s", url, last_error)
        raise YouTubeDownloadError(public_download_error(last_error))

    return None


def _provider_order(config, *, skip_proxy: bool) -> list[str]:
    """Proxy, API Router, bounded Apify pool, then direct yt-dlp."""
    order: list[str] = []
    if proxy_configured(config) and not skip_proxy:
        order.append(YOUTUBE_DOWNLOAD_PROVIDER_YTDLP_PROXY)
    # A configured proxy always uses the independent paid backups before
    # retrying yt-dlp from the same datacenter that YouTube already blocks.
    primary = config.youtube_download_provider
    paid = [YOUTUBE_DOWNLOAD_PROVIDER_RAPIDAPI, YOUTUBE_DOWNLOAD_PROVIDER_APIFY]
    if proxy_configured(config) or primary == YOUTUBE_DOWNLOAD_PROVIDER_RAPIDAPI:
        rest = [*paid, YOUTUBE_DOWNLOAD_PROVIDER_YTDLP]
    elif primary == YOUTUBE_DOWNLOAD_PROVIDER_APIFY:
        rest = [YOUTUBE_DOWNLOAD_PROVIDER_APIFY, YOUTUBE_DOWNLOAD_PROVIDER_RAPIDAPI,
                YOUTUBE_DOWNLOAD_PROVIDER_YTDLP]
    else:
        rest = [YOUTUBE_DOWNLOAD_PROVIDER_YTDLP, *paid]
    order.extend(rest)
    return order


def _note_attempt(provider: str, video_id: str, task_id: Optional[str], budget: ByteBudget, before: int, *, outcome: str, error: Optional[str] = None) -> None:
    log_youtube_attempt(
        provider=provider,
        video_id=video_id,
        kind="full",
        outcome=outcome,
        nbytes=max(0, budget.snapshot() - before),
        task_id=task_id,
        error=error,
    )


def download_youtube_video(
    url: str,
    max_retries: int = 3,
    task_id: Optional[str] = None,
    quality: Optional[str] = None,
    *,
    budget: Optional[ByteBudget] = None,
    skip_proxy: bool = False,
    errors: Optional[list[str]] = None,
) -> Optional[Path]:
    """
    Download a full YouTube video using the configured provider chain.

    When ``YOUTUBE_PROXY_URL`` is set, a 1080p yt-dlp download through that
    proxy is attempted first. The clip pipeline prefers audio-then-sections
    and uses this full-file chain only as a fallback. ``errors`` collects each
    provider's failure reason (redacted) for callers that report it.
    """
    logger.info("Starting YouTube download: %s", url)

    video_id = get_youtube_video_id(url)
    if not video_id:
        logger.error("Could not extract video ID from URL: %s", url)
        return None

    downloader = YouTubeDownloader()
    disk = check_disk_space(downloader.temp_dir)
    if not disk.get("sufficient", True):
        avail_mb = (disk.get("available_bytes") or 0) // (1024 * 1024)
        raise YouTubeDownloadError(
            f"Not enough free disk space in temp storage ({avail_mb} MB available) to safely download source video."
        )
    # Reuse compatible .part partial downloads on retries/restarts instead of
    # wiping progress back to zero; only check final completed cache files.
    _prepare_resumable_download(downloader.temp_dir, video_id, quality=quality)

    config = get_config()
    job_budget = budget or ByteBudget(getattr(config, "youtube_download_max_bytes", 2_000_000_000))
    geo_error: Optional[BaseException] = None
    attempted_providers = 0

    for provider in _provider_order(config, skip_proxy=skip_proxy):
        if provider == YOUTUBE_DOWNLOAD_PROVIDER_RAPIDAPI and not config.rapidapi_youtube_api_key:
            continue
        if provider == YOUTUBE_DOWNLOAD_PROVIDER_APIFY and not config.apify_api_token:
            logger.info("APIFY_API_TOKEN not set; skipping Apify download for %s", url)
            continue
        if attempted_providers or skip_proxy:
            report_download_recovery(
                DownloadRecovery.ANOTHER_BACKUP if attempted_providers > (0 if skip_proxy else 1)
                else DownloadRecovery.BACKUP
            )
        attempted_providers += 1
        before = job_budget.snapshot()
        try:
            if provider == YOUTUBE_DOWNLOAD_PROVIDER_YTDLP_PROXY:
                downloaded_path = download_full_with_proxy(
                    url, video_id, downloader.temp_dir, task_id=task_id, budget=job_budget, quality=quality,
                )
            elif provider == YOUTUBE_DOWNLOAD_PROVIDER_RAPIDAPI:
                downloaded_path = download_video_via_rapidapi(
                    video_id, downloader.temp_dir, config.rapidapi_youtube_api_key,
                    quality=_resolve_apify_quality(url, quality),
                    timeout_seconds=config.rapidapi_youtube_timeout_seconds,
                )
            elif provider == YOUTUBE_DOWNLOAD_PROVIDER_YTDLP:
                downloaded_path = _download_youtube_video_with_ytdlp(url, max_retries, task_id, quality)
            else:
                downloaded_path = download_youtube_video_with_apify(url, video_id, quality)
        except DownloadBudgetExceeded as exc:
            _note_attempt(provider, video_id, task_id, job_budget, before, outcome="failure", error=str(exc))
            raise
        except ApifyDownloadError as exc:
            _note_attempt(provider, video_id, task_id, job_budget, before, outcome="failure", error=str(exc))
            if errors is not None:
                errors.append(public_download_error(exc))
            if exc.permanent:
                if geo_error is not None:
                    raise YouTubeGeoRestrictedError() from geo_error
                return None
            continue
        except Exception as exc:
            if is_geo_restricted_error(exc):
                geo_error = exc
            _note_attempt(provider, video_id, task_id, job_budget, before, outcome="failure", error=str(exc))
            logger.warning(
                "%s download failed for %s: %s", provider, url, redact_secrets(str(exc)),
            )
            if errors is not None:
                errors.append(public_download_error(exc))
            continue

        if not downloaded_path:
            _note_attempt(provider, video_id, task_id, job_budget, before, outcome="failure", error="no file")
            logger.warning("%s download failed for %s", provider, url)
            continue

        file_size = downloaded_path.stat().st_size if downloaded_path.is_file() else 0
        if job_budget.snapshot() == before and file_size:
            try:
                job_budget.add(file_size)
            except DownloadBudgetExceeded as exc:
                _note_attempt(provider, video_id, task_id, job_budget, before, outcome="failure", error=str(exc))
                raise
        width, height = _get_local_video_dimensions(downloaded_path)
        logger.info(
            "YouTube download successful via %s: %s (%s bytes, %sx%s)",
            provider,
            downloaded_path.name,
            file_size,
            width,
            height,
        )
        _note_attempt(provider, video_id, task_id, job_budget, before, outcome="success")
        return downloaded_path

    logger.error("All YouTube download providers failed for %s", url)
    if geo_error is not None:
        raise YouTubeGeoRestrictedError() from geo_error
    return None


async def async_download_youtube_video(
    url: str,
    max_retries: int = 3,
    task_id: Optional[str] = None,
    quality: Optional[str] = None,
    *,
    budget: Optional[ByteBudget] = None,
    skip_proxy: bool = False,
) -> Optional[Path]:
    logger.info(f"Starting async YouTube download: {url}")
    return await asyncio.to_thread(
        download_youtube_video,
        url,
        max_retries,
        task_id,
        quality,
        budget=budget,
        skip_proxy=skip_proxy,
    )


def get_video_duration(url: str) -> Optional[int]:
    """Get video duration in seconds without downloading."""
    video_info = get_youtube_video_info(url)
    return video_info.get("duration") if video_info else None


def is_video_suitable_for_processing(
    url: str, min_duration: int = 60, max_duration: int = 7200
) -> bool:
    """
    Check if video is suitable for processing based on duration and other factors.
    Default limits: 1 minute to 2 hours.
    """
    video_info = get_youtube_video_info(url)
    if not video_info:
        return False

    duration = video_info.get("duration", 0)

    # Check duration constraints
    if duration < min_duration or duration > max_duration:
        logger.warning(
            f"Video duration {duration}s outside allowed range ({min_duration}-{max_duration}s)"
        )
        return False

    # Additional checks could go here (e.g., content type, quality, etc.)

    return True


from .youtube_storage_cleanup import cleanup_downloaded_files  # noqa: F401 - re-exported for existing callers


# Backward compatibility functions
def extract_video_id(url: str) -> Optional[str]:
    """Backward compatibility wrapper."""
    return get_youtube_video_id(url)
