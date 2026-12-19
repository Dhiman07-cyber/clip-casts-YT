"""Filesystem cleanup for downloaded YouTube media.

Separate from ``youtube_utils`` so maintenance workers can delete stale
downloads without importing yt-dlp and the media pipeline.
"""

from __future__ import annotations

import json
import logging
import uuid
from pathlib import Path
from typing import Optional

from .config import get_config

logger = logging.getLogger(__name__)


def cleanup_downloaded_files(
    video_id: str,
    source_path: Optional[Path] = None,
    *,
    remove_cache_media: bool = False,
):
    """Remove downloaded media while retaining word timings for cached jobs.

    Files under ``youtube-cache`` are the reusable audio and section store.
    ``youtube-work`` holds a per-job timeline assembled from that store and
    can be removed once clips have been rendered.
    """
    from .youtube_source import WORK_DIRNAME, is_preserved_cache_path, is_youtube_work_path

    if is_preserved_cache_path(source_path):
        if not remove_cache_media or source_path is None:
            logger.info("Keeping cached YouTube source for %s", video_id)
            return
        cache_dir = source_path if source_path.is_dir() else source_path.parent
        for item in list(cache_dir.iterdir()):
            if item.name.endswith(".transcript_cache.json"):
                continue
            if item.is_file() and item.suffix.lower() in {".mp4", ".webm", ".mkv", ".m4a", ".mp3", ".part", ".ytdl"}:
                try:
                    item.unlink(missing_ok=True)
                    logger.info("Cleaned up cached media %s for %s", item.name, video_id)
                except OSError as exc:
                    logger.warning("Failed to cleanup cached media %s: %s", item.name, exc)
        return
    if is_youtube_work_path(source_path):
        work_dir = source_path if source_path.is_dir() else source_path.parent
        if WORK_DIRNAME in work_dir.parts and work_dir.name != WORK_DIRNAME:
            import shutil
            shutil.rmtree(work_dir, ignore_errors=True)
            logger.info("Removed temporary YouTube timeline for %s", video_id)
        return

    temp_dir = Path(get_config().temp_dir)
    provider_dir = False
    if source_path is not None and source_path.parent.name.startswith((f"apify-{video_id}-", f"rapidapi-{video_id}-", f"proxy-{video_id}-")):
        candidate = source_path.parent.resolve()
        if candidate.parent != temp_dir.resolve():
            logger.warning("Refusing source cleanup outside the configured download directory")
            return
        if candidate.name.startswith(f"proxy-{video_id}-"):
            # A proxy attempt now owns a unique directory. Retain reusable
            # timings at the stable per-video path before removing that media.
            sidecar = source_path.with_suffix(".transcript_cache.json")
            canonical = temp_dir / f"{video_id}.transcript_cache.json"
            temporary = canonical.with_name(f".{canonical.name}.{uuid.uuid4().hex}.tmp")
            try:
                payload = json.loads(sidecar.read_text(encoding="utf-8"))
                if isinstance(payload, dict) and isinstance(payload.get("words"), list) and payload["words"]:
                    temporary.write_text(json.dumps(payload), encoding="utf-8")
                    temporary.replace(canonical)
                    sidecar.unlink(missing_ok=True)
            except (OSError, ValueError):
                pass  # Keep any existing sidecar if canonical persistence fails.
            finally:
                try:
                    temporary.unlink(missing_ok=True)
                except OSError:
                    logger.warning("Could not remove temporary transcript sidecar for %s", video_id)
        temp_dir = candidate
        provider_dir = True

    for file_path in temp_dir.glob(f"{video_id}.*"):
        if file_path.name == f"{video_id}.transcript_cache.json":
            continue
        try:
            if file_path.is_file():
                file_path.unlink()
                logger.info(f"Cleaned up: {file_path.name}")
        except Exception as e:
            logger.warning(f"Failed to cleanup {file_path.name}: {e}")

    # prepare_source leaves an empty flock file next to the download. The
    # inode stays while the video is live so two workers cannot normalize
    # different files under the same name. Once the video is gone, the lock
    # is the only thing that would keep this directory from being removed.
    if source_path is not None and not source_path.is_dir():
        for leftover in (
            source_path.with_name(f".{source_path.name}.normalize.lock"),
            *source_path.parent.glob(f".{source_path.name}.*.capped.mp4"),
        ):
            try:
                leftover.unlink(missing_ok=True)
            except OSError as exc:
                logger.warning("Failed to cleanup %s: %s", leftover.name, exc)

    if provider_dir:
        try:
            temp_dir.rmdir()
        except OSError:
            pass  # Keep a directory containing cached word timings or other files.
