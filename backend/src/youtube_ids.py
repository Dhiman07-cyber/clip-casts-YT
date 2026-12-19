"""Pure YouTube URL parsing.

Kept free of network and media imports so light maintenance processes (the
cron worker, media cleanup) can resolve a video id without loading the video
pipeline.
"""

from __future__ import annotations

import re
from typing import Optional
from urllib.parse import parse_qs, urlparse

_YOUTUBE_ID = re.compile(r"[A-Za-z0-9_-]{11}")
_YOUTUBE_PATH_MARKERS = {"embed", "shorts", "live", "v"}


def is_youtube_host(host: str) -> bool:
    host = (host or "").lower().removeprefix("www.")
    return (
        host in {"youtu.be", "youtube.com", "youtube-nocookie.com"}
        or host.endswith(".youtube.com")
        or host.endswith(".youtube-nocookie.com")
    )


def get_youtube_video_id(url: str) -> Optional[str]:
    """
    Extract the 11-character video id from a YouTube link.

    Mirrors ``frontend/src/lib/youtube-url.ts``: watch (``v=`` anywhere in the
    query), youtu.be share, shorts, live, embed and ``/v/`` paths on
    youtube.com, its subdomains (www, m, music) and youtube-nocookie.com.
    Only the host decides, so a YouTube link inside another site's query
    string is not a YouTube source.
    """
    if not isinstance(url, str) or not url.strip():
        return None

    url = url.strip()
    if "://" not in url:
        url = f"https://{url}"
    try:
        parsed = urlparse(url)
        host = parsed.hostname or ""
    except ValueError:
        return None
    if parsed.scheme.lower() not in {"http", "https"} or not is_youtube_host(host):
        return None

    parts = [part for part in parsed.path.split("/") if part]
    if host.lower().removeprefix("www.") == "youtu.be":
        candidate = parts[0] if parts else None
    else:
        candidate = next(
            (value for value in parse_qs(parsed.query).get("v", []) if _YOUTUBE_ID.fullmatch(value)),
            None,
        )
        if not candidate and len(parts) >= 2 and parts[0].lower() in _YOUTUBE_PATH_MARKERS:
            candidate = parts[1]
    return candidate if candidate and _YOUTUBE_ID.fullmatch(candidate) else None
