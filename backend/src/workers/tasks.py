"""
Worker tasks - background jobs processed by arq workers.
"""

import asyncio
import logging
from typing import Dict, Any, Optional
import json
from arq import Retry
from arq.worker import func
from ..repositories.task_run_guard import TaskRunBusy
from ..youtube_proxy_trial import run_trial_job
from .maintenance import (  # noqa: F401 - cron entrypoints re-exported for callers/tests
    _social_service,
    advance_live_sessions,
    dispatch_scheduled_social_posts,
    enforce_youtube_data_retention,
    refresh_social_metrics,
    sync_youtube_publications,
    unlock_paid_previews,
)
from .watchdog import (  # noqa: F401 - recovery entrypoints re-exported for callers/tests
    MAX_AUTO_RECOVERY_RETRIES,
    _requeue_recovered_task,
    sweep_stalled_tasks,
)

from ..observability import configure_logging, set_trace_id, set_user_id

configure_logging()

logger = logging.getLogger(__name__)

_ACTIVE_VIDEO_TASKS = 0


def get_active_video_tasks() -> int:
    """Return active video processing tasks inside this worker process."""
    return _ACTIVE_VIDEO_TASKS


async def process_video_task(
    ctx: Dict[str, Any],
    task_id: str,
    url: str,
    source_type: str,
    user_id: str,
    font_family: Optional[str] = None,
    font_size: Optional[int] = None,
    font_color: Optional[str] = None,
    caption_template: str = "default",
    processing_mode: str = "fast",
    output_format: str = "vertical",
    add_subtitles: bool = True,
    cleanup_settings: Dict[str, Any] | None = None,
    clip_length: str = "auto",
) -> Dict[str, Any]:
    """
    Background worker task to process a video.

    Args:
        ctx: arq context (provides Redis connection and other utilities)
        task_id: Task ID to update
        url: Video URL or file path
        source_type: "youtube" or "upload"
        user_id: User ID who created the task
        font_family: Font family for subtitles
        font_size: Font size for subtitles
        font_color: Font color for subtitles

    Returns:
        Dict with processing results
    """
    from ..database import AsyncSessionLocal
    from ..runtime_settings import load_runtime_settings_cache
    from ..services.task_service import TaskService
    from ..workers.progress import ProgressTracker

    set_trace_id(f"task-{task_id}")
    set_user_id(user_id)
    logger.info(f"Worker processing task {task_id}")

    from ..font_registry import fetch_user_font
    from ..utils.async_helpers import run_in_thread
    from .video_admission import (
        UPLOAD_LOST_MESSAGE,
        UPLOAD_WAIT_MESSAGE,
        admit_video_job,
        hold_for_upload,
        release_video_slot,
        wake_next_video_jobs,
    )

    job_args = (
        task_id,
        url,
        source_type,
        user_id,
        font_family,
        font_size,
        font_color,
        caption_template,
        processing_mode,
        output_format,
        add_subtitles,
        cleanup_settings,
        clip_length,
    )

    # Create progress tracker
    progress = ProgressTracker(ctx["redis"], task_id)

    async with AsyncSessionLocal() as db:
        from ..repositories.task_repository import TaskRepository

        await load_runtime_settings_cache(db)
        task_record = await TaskRepository.get_task_by_id(db, task_id)
        task_team_id = task_record.get("team_id") if task_record else None
        decision = await admit_video_job(
            ctx, db, task_id=task_id, user_id=user_id, job_args=job_args, url=url
        )
        if decision != "run":
            logger.info("Video task %s admission=%s", task_id, decision)
            return {"task_id": task_id, "admission": decision}

        # An upload this machine cannot read yet goes back on the queue.
        decision = await hold_for_upload(
            ctx,
            db,
            task_id=task_id,
            user_id=user_id,
            url=url,
            job_args=job_args,
            team_id=task_team_id,
        )
        if decision != "run":
            if decision == "failed":
                await progress.error(UPLOAD_LOST_MESSAGE)
            else:
                await progress.update(0, UPLOAD_WAIT_MESSAGE, "queued")
            return {"task_id": task_id, "admission": decision}

        # Admission only read. Close that transaction before the render writes.
        await db.commit()
        task_service = TaskService(db)
        if font_family:
            try:
                # A font the user uploaded lives on the API's disk and in object storage.
                await run_in_thread(fetch_user_font, font_family, user_id)
            except Exception:
                logger.warning("Could not fetch font for task %s; captions use the default", task_id, exc_info=True)

        _counted_active = False
        heartbeat_stop = asyncio.Event()
        heartbeat_task: Optional[asyncio.Task] = None

        async def _heartbeat_loop() -> None:
            while not heartbeat_stop.is_set():
                try:
                    await asyncio.wait_for(heartbeat_stop.wait(), timeout=45.0)
                    break
                except asyncio.TimeoutError:
                    pass
                try:
                    async with AsyncSessionLocal() as hb_db:
                        await TaskRepository.touch_worker_heartbeat(hb_db, task_id)
                except Exception:
                    logger.debug("Worker heartbeat write skipped for task %s", task_id, exc_info=True)

        try:
            global _ACTIVE_VIDEO_TASKS
            _ACTIVE_VIDEO_TASKS += 1
            _counted_active = True
            heartbeat_task = asyncio.create_task(_heartbeat_loop())
            # Progress callback
            async def update_progress(
                percent: int,
                message: str,
                status: str = "processing",
                details: Optional[dict] = None,
            ):
                await progress.update(percent, message, status, details=details)
                if not details or details.get("stage") != "downloading":
                    logger.info(f"Task {task_id}: {percent}% - {message}")
                else:
                    logger.debug(f"Task {task_id}: {percent}% - {message}")

            async def should_cancel() -> bool:
                cancelled = await ctx["redis"].get(f"task_cancel:{task_id}")
                return bool(cancelled)

            async def clip_ready_callback(
                clip_index: int, total_clips: int, clip_data: dict
            ):
                await progress.clip_ready(clip_index, total_clips, clip_data)

            # Process the video
            result = await run_trial_job(
                task_service.process_task, ctx["redis"], task_id, source_type,
                task_id=task_id,
                url=url,
                source_type=source_type,
                user_id=user_id,
                font_family=font_family,
                font_size=font_size,
                font_color=font_color,
                caption_template=caption_template,
                processing_mode=processing_mode,
                output_format=output_format,
                add_subtitles=add_subtitles,
                progress_callback=update_progress,
                should_cancel=should_cancel,
                clip_ready_callback=clip_ready_callback,
                cleanup_settings=cleanup_settings,
                clip_length=clip_length,
            )

            logger.info(f"Task {task_id} completed successfully")
            await _maybe_auto_schedule_youtube(db, config, task_id, user_id, task_team_id)
            return result

        except TaskRunBusy:
            # A resume request may still own the guard while publishing this job.
            # Retry without rewriting task state or creating a dead-letter entry.
            raise Retry(defer=2)
        except Exception as e:
            logger.error(f"Task {task_id} failed: {e}", exc_info=True)
            try:
                job_try = int(ctx.get("job_try", 1))
                max_tries = int(getattr(WorkerSettings, "max_tries", 3))
                if job_try >= max_tries:
                    payload = {
                        "task_id": task_id,
                        "error": str(e),
                        "tries": job_try,
                    }
                    await ctx["redis"].set(
                        f"dead_letter:{task_id}", json.dumps(payload)
                    )
                    await ctx["redis"].sadd("tasks:dead_letter", task_id)
                    await progress.error("Task failed permanently after retries")
            except Exception:
                logger.exception("Failed to persist dead-letter payload")
            # Error will be caught by arq and task status will be updated
            raise
        finally:
            heartbeat_stop.set()
            if heartbeat_task is not None:
                heartbeat_task.cancel()
                try:
                    await heartbeat_task
                except BaseException:
                    pass
            if _counted_active:
                _ACTIVE_VIDEO_TASKS = max(0, _ACTIVE_VIDEO_TASKS - 1)
            # Reclaim NumPy/OpenCV/Whisper buffers between queued videos so RSS stays flat.
            import gc
            gc.collect()
            # The slot is held only while this process is actually rendering.
            await release_video_slot(ctx["redis"], user_id, task_id, team_id=task_team_id)
            # Hand it to the workspace's next task now instead of after its deferral.
            try:
                async with AsyncSessionLocal() as wake_db:
                    await wake_next_video_jobs(
                        wake_db, ctx["redis"], user_id, team_id=task_team_id
                    )
            except Exception:
                logger.exception("Could not wake the next video task after task %s", task_id)


async def transcribe_source_task(
    ctx: Dict[str, Any],
    job_id: str,
    url: str,
    source_type: str,
    user_id: str,
    processing_mode: str = "fast",
    download_quality: Optional[str] = None,
    source_title: Optional[str] = None,
    duration_seconds: Optional[float] = None,
) -> Dict[str, Any]:
    """Download/reuse source media, transcribe it, and cache transcript + word timings for external AI."""
    from pathlib import Path
    from ..config import get_config
    from ..database import AsyncSessionLocal
    from ..media.upload_ingest import materialize_stored_upload
    from ..media_storage import MediaStorage
    from ..repositories.cache_repository import CacheRepository
    from ..runtime_settings import load_runtime_settings_cache
    from ..services.task_service import TaskService
    from ..services.video_service import VideoService
    from ..stream_source import PROCESSING_OPERATION, download_stream_audio, download_stream_video
    from ..stream_transfer import run_stream_download
    from ..utils.async_helpers import run_in_thread
    from ..youtube_proxy import ByteBudget, proxy_configured
    from ..youtube_source import cached_full_media, download_analysis_source, resolve_full_youtube_download
    from ..youtube_utils import download_youtube_video, get_youtube_video_id

    set_trace_id(f"transcribe-{job_id}")
    set_user_id(user_id)
    redis_conn = ctx["redis"]
    redis_key = f"transcribe_job:{job_id}"

    async def _update_state(**fields: Any) -> None:
        raw = await redis_conn.get(redis_key)
        state = json.loads(raw) if raw else {"job_id": job_id, "user_id": user_id}
        state.update(fields)
        await redis_conn.set(redis_key, json.dumps(state), ex=86400)

    try:
        await _update_state(status="processing", progress=15, message="Fetching video/audio for transcription...")
        async with AsyncSessionLocal() as db:
            await load_runtime_settings_cache(db)
            config = get_config()
            media_key = TaskService._build_cache_key(url, source_type, processing_mode, download_quality, None)
            cache_key = TaskService._build_transcript_cache_key(media_key, config, processing_mode)

            existing = await CacheRepository.get_cache(db, cache_key)
            if existing and existing.get("transcript_text"):
                await _update_state(
                    status="completed",
                    progress=100,
                    message="Transcript loaded from cache",
                    cached=True,
                    transcript=existing["transcript_text"],
                )
                return {"job_id": job_id, "status": "completed", "cached": True}

            video_path: Optional[Path] = None
            if source_type == "youtube":
                video_id = get_youtube_video_id(url)
                job_budget = ByteBudget(getattr(config, "youtube_download_max_bytes", 2_000_000_000))
                cached_full = (
                    await run_in_thread(cached_full_media, video_id, download_quality)
                    if video_id
                    else None
                )
                if cached_full:
                    video_path = cached_full
                elif proxy_configured(config) and video_id:
                    def _resolve():
                        def _dl_full():
                            return resolve_full_youtube_download(
                                url,
                                video_id,
                                lambda **kw: download_youtube_video(url, 3, job_id, download_quality, **kw),
                                task_id=job_id,
                                budget=job_budget,
                                skip_proxy=True,
                                quality=download_quality,
                            )

                        return download_analysis_source(
                            url,
                            video_id,
                            task_id=job_id,
                            budget=job_budget,
                            duration=float(duration_seconds) if duration_seconds else None,
                            download_full=_dl_full,
                        )

                    video_path, _audio_first = await run_in_thread(_resolve)
                else:
                    video_path = await VideoService.download_video(
                        url, task_id=job_id, quality=download_quality, budget=job_budget
                    )
            elif source_type in {"twitch", "kick"}:
                try:
                    video_path = await run_stream_download(
                        download_stream_audio, url, None, job_id, operation=PROCESSING_OPERATION
                    )
                except Exception:
                    video_path = await run_stream_download(
                        download_stream_video, url, duration_seconds, job_id, operation=PROCESSING_OPERATION
                    )
            else:
                if url.startswith("upload://s3/"):
                    video_path = await run_in_thread(VideoService.resolve_local_video_path, url)
                else:
                    video_path = await materialize_stored_upload(url)
                    if video_path is None or not video_path.exists():
                        video_path = VideoService.resolve_local_video_path(url)

            if not video_path or not Path(video_path).exists():
                raise RuntimeError("Could not download or locate source video for transcription.")

            await _update_state(status="processing", progress=45, message="Generating timestamped transcript...")
            transcript = await VideoService.generate_transcript(
                Path(video_path),
                processing_mode=processing_mode,
                source_url=url if source_type == "youtube" else None,
                source_duration=duration_seconds,
            )
            await VideoService._persist_source_metadata(Path(video_path))
            stored_path = (
                MediaStorage().source_reference(url)
                if url.startswith("upload://s3/")
                else str(video_path)
            )
            await CacheRepository.upsert_cache(
                db,
                cache_key=cache_key,
                media_cache_key=media_key,
                source_url=url,
                source_type=source_type,
                video_path=stored_path,
                transcript_text=transcript,
            )
            await _update_state(
                status="completed",
                progress=100,
                message="Transcript ready",
                cached=False,
                title=source_title,
                duration_seconds=duration_seconds,
                transcript=transcript,
            )
            return {"job_id": job_id, "status": "completed", "cached": False}
    except Exception as exc:
        logger.error("Transcribe job %s failed: %s", job_id, exc, exc_info=True)
        await _update_state(status="error", progress=0, message="Transcription failed", error=str(exc))
        raise


async def publish_social_post(ctx: Dict[str, Any], post_id: str) -> Dict[str, Any]:
    """Upload one queued social post to its platform."""
    from ..database import AsyncSessionLocal

    set_trace_id(f"social-{post_id}")
    logger.info("Worker publishing social post %s", post_id)
    async with AsyncSessionLocal() as db:
        service = await _social_service(db)
        try:
            post = await service.publish_post(post_id)
        except Exception as exc:
            # Failures are recorded on the post row; never let arq retry blindly.
            # Cancellation (job timeout, shutdown) propagates; the stale
            # publishing sweep fails that post. Logged without a traceback
            # because provider errors can carry request URLs.
            from ..social.base import redact

            logger.error(
                "Publishing social post %s crashed (%s): %s",
                post_id,
                type(exc).__name__,
                redact(exc),
            )
            return {"post_id": post_id, "status": "error"}
    return {"post_id": post_id, "status": post.get("status")}


async def _maybe_auto_schedule_youtube(
    db, config, task_id: str, user_id: Optional[str], team_id: Optional[str]
) -> None:
    """Auto-schedule newly generated clips if the task requested auto_schedule."""
    if not user_id:
        return
    try:
        from ..repositories.task_repository import TaskRepository
        from ..services.youtube_publisher_service import YouTubePublisherService

        meta = await TaskRepository.load_source_metadata(db, task_id)
        yt_meta = meta.get("youtube_publishing") if isinstance(meta, dict) else None
        if not isinstance(yt_meta, dict) or yt_meta.get("auto_schedule") is not True:
            return
        channel_ids = [
            str(cid).strip()
            for cid in (yt_meta.get("channel_ids") or [])
            if str(cid).strip()
        ]
        if not channel_ids:
            return
        svc = YouTubePublisherService(db, config)
        ready_clips = await svc.list_ready_clips(
            user_id, team_id=team_id, task_id=task_id, limit=50
        )
        if not ready_clips:
            return
        assignments = [
            {
                "clip_id": clip["id"],
                "social_account_id": account_id,
                **({"category_id": yt_meta["category_id"]} if yt_meta.get("category_id") else {}),
                **({"category_name": yt_meta["category_name"]} if yt_meta.get("category_name") else {}),
                **({"language": yt_meta["language"]} if yt_meta.get("language") else {}),
            }
            for account_id in channel_ids
            for clip in ready_clips
        ]
        await svc.create_batch(
            user_id,
            {
                "name": f"Auto-scheduled ({yt_meta.get('category_name') or 'YouTube'})",
                "assignments": assignments,
                "confirm": True,
            },
            team_id=team_id,
        )
    except Exception as exc:  # noqa: BLE001 - never fail clip generation on auto-schedule
        logger.warning("Auto-schedule YouTube failed for task %s: %s", task_id, exc)


async def _acquire_yt_upload_slot(redis, item_id: str, limit: int) -> Optional[str]:
    """Acquire one of ``limit`` conservative YouTube upload slots in Redis."""
    for idx in range(max(1, limit)):
        key = f"yt_upload_slot:{idx}"
        acquired = await redis.set(key, item_id, ex=3600, nx=True)
        if acquired:
            return key
    return None


async def upload_youtube_publication_item(
    ctx: Dict[str, Any], item_id: str
) -> Dict[str, Any]:
    """Upload and optionally schedule one Clips-Cast-YT YouTube publication item."""
    from ..config import get_config
    from ..database import AsyncSessionLocal
    from ..runtime_settings import load_runtime_settings_cache
    from ..services.youtube_publisher_service import YouTubePublisherService
    from ..social.base import redact

    set_trace_id(f"ytpub-{item_id}")
    config = get_config()
    redis = ctx["redis"]
    slot_key = await _acquire_yt_upload_slot(
        redis, item_id, config.youtube_upload_concurrency
    )
    if slot_key is None:
        logger.info(
            "YouTube upload concurrency limit (%s) reached; deferring item %s",
            config.youtube_upload_concurrency,
            item_id,
        )
        raise Retry(defer=15)

    try:
        async with AsyncSessionLocal() as db:
            await load_runtime_settings_cache(db)
            service = YouTubePublisherService(db, config)
            try:
                item = await service.process_publication_item(item_id)
                return {"item_id": item_id, "status": item.get("status")}
            except Exception as exc:  # noqa: BLE001
                logger.error(
                    "Uploading YouTube item %s crashed (%s): %s",
                    item_id,
                    type(exc).__name__,
                    redact(exc),
                )
                return {"item_id": item_id, "status": "error"}
    finally:
        try:
            current_holder = await redis.get(slot_key)
            if isinstance(current_holder, bytes):
                current_holder = current_holder.decode()
            if current_holder == item_id:
                await redis.delete(slot_key)
        except Exception:  # noqa: BLE001
            pass


SCRATCH_SWEEP_SECONDS = 10 * 60
ORPHAN_SWEEP_EVERY = 36  # passes, about six hours


async def check_media_volume(redis) -> None:
    """Refuse to render into a disk the API cannot read.

    With local storage, finished clips are files the API serves from its own
    disk. That only works when this worker mounts the same volume. A worker
    on another machine needs MEDIA_STORAGE=s3.
    """
    from ..config import get_config
    from ..local_volume import API_VOLUME_KEY, volume_id

    config = get_config()
    if config.media_storage == "s3":
        return
    api_volume = await redis.get(API_VOLUME_KEY)
    if isinstance(api_volume, bytes):
        api_volume = api_volume.decode()
    if api_volume and api_volume != volume_id(config.temp_dir):
        raise RuntimeError(
            "This worker does not share the API's media volume (TEMP_DIR). "
            "Mount the same volume, or set MEDIA_STORAGE=s3 on the API and every worker "
            "so they exchange media through object storage."
        )


async def _maintain_scratch_forever() -> None:
    """Each machine cleans its own disk; the scheduler only sees the one it runs on."""
    import asyncio
    import random

    from .media_cleanup import maintain_local_scratch

    passes = 0
    # Workers started together should not all sweep in the same second.
    await asyncio.sleep(random.uniform(30, 120))
    while True:
        try:
            await maintain_local_scratch(orphans=passes % ORPHAN_SWEEP_EVERY == 0)
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.exception("Local scratch cleanup failed; it runs again next pass")
        passes += 1
        await asyncio.sleep(SCRATCH_SWEEP_SECONDS)


MAX_AUTO_RECOVERY_RETRIES = 3


async def _recover_interrupted_host_jobs(redis) -> None:
    """Recover tasks stranded in 'processing' if the prior worker process on this host died."""
    if not hasattr(redis, "zrange"):
        return
    try:
        raw_jobs = await redis.zrange(host_jobs.host_jobs_key(), 0, -1)
    except Exception:
        logger.debug("Could not inspect interrupted host jobs on startup", exc_info=True)
        return
    if not raw_jobs:
        return

    from arq.constants import in_progress_key_prefix
    from ..database import AsyncSessionLocal
    from ..repositories.task_repository import TaskRepository

    job_ids = [
        item.decode() if isinstance(item, bytes) else str(item)
        for item in raw_jobs
    ]
    for job_id in job_ids:
        try:
            await redis.zrem(host_jobs.host_jobs_key(), job_id)
            await redis.delete(in_progress_key_prefix + job_id)
        except Exception:
            pass

    task_ids = [jid.split(":", 1)[0].strip() for jid in job_ids if jid.strip()]
    if not task_ids:
        return

    async with AsyncSessionLocal() as db:
        for tid in dict.fromkeys(task_ids):
            try:
                task = await TaskRepository.get_task_by_id(db, tid)
                if not task or task.get("status") != "processing":
                    continue
                await _requeue_recovered_task(db, redis, task, reason="worker_restart")
            except Exception:
                logger.exception("Failed recovering interrupted task %s on startup", tid)


async def on_worker_startup(ctx: Dict[str, Any]) -> None:
    import asyncio

    from .redis_settings import use_socket_options

    await use_socket_options(ctx["redis"])
    await check_media_volume(ctx["redis"])
    await _recover_interrupted_host_jobs(ctx["redis"])
    hold = overflow.overflow_after_seconds()
    if hold:
        overflow.take_only_overflow(ctx["redis"], DEFAULT_QUEUE_NAME, hold)
        logger.info("Overflow worker: takes video jobs once they have waited %s s", hold)
    ctx["scratch_maintenance"] = asyncio.create_task(_maintain_scratch_forever())


async def on_worker_shutdown(ctx: Dict[str, Any]) -> None:
    import asyncio

    maintenance = ctx.get("scratch_maintenance")
    if maintenance is not None:
        maintenance.cancel()
        try:
            await maintenance
        except asyncio.CancelledError:
            pass


from ..services.editor_service import prepare_editor, export_editor, apply_editor_export, combine_editor
from ..services.editor_fx_analysis import ANALYSIS_JOB_TIMEOUT_SECONDS, editor_fx_analysis
from ..services.fx_clip_jobs import FX_CLIP_JOB_TIMEOUT_SECONDS, fx_clip_job
from ..services.clip_export_service import (
    CLIP_EXPORT_JOB_TIMEOUT_SECONDS,
    export_clip_preset,
)
from ..services.social_service import PUBLISH_JOB_TIMEOUT_SECONDS
from ..services.youtube_publisher_service import UPLOAD_JOB_TIMEOUT_SECONDS
from . import arq_resilience, host_jobs, overflow
from .job_queue import DEFAULT_QUEUE_NAME
from .queue_delay import on_video_job_start

# A Redis blip while claiming a job must not end the worker (arq_resilience.py).
arq_resilience.install()


async def on_video_job_begin(ctx) -> None:
    await on_video_job_start(ctx)
    # Lets the render autoscaler see that this machine is busy (host_jobs.py).
    await host_jobs.record_job_start(ctx)


# Worker configuration for arq
class WorkerSettings:
    """Configuration for arq worker."""

    from ..config import Config
    from .redis_settings import arq_redis_settings

    config = Config()

    # Functions to run
    functions = [
        process_video_task,
        func(transcribe_source_task, timeout=3600, max_tries=2),
        prepare_editor,
        export_editor,
        apply_editor_export,
        combine_editor,
        # Studio face track and person matte (dynamic edits). Idempotent per media version, so a retry is safe.
        func(editor_fx_analysis, timeout=ANALYSIS_JOB_TIMEOUT_SECONDS, max_tries=2),
        # Clip edits that re-render dynamic-edits clips (settings, captions, trim, split, merge; §13.0). One try:
        # a retry would render the edit twice. The job keeps its own max(1800, 120 x clips) budget inside this cap.
        func(fx_clip_job, timeout=FX_CLIP_JOB_TIMEOUT_SECONDS, max_tries=1),
        # One try: a lost running export is failed by the heartbeat sweep, and a
        # retry would start a second encode for the same row.
        func(
            export_clip_preset,
            timeout=CLIP_EXPORT_JOB_TIMEOUT_SECONDS,
            max_tries=1,
        ),
        # Results are not kept so a finished job's id ("social:{post}:{attempt}")
        # frees up; a dead job's post is failed by the stale-publishing sweep.
        func(publish_social_post, timeout=PUBLISH_JOB_TIMEOUT_SECONDS, keep_result=0),
        func(upload_youtube_publication_item, timeout=UPLOAD_JOB_TIMEOUT_SECONDS, keep_result=0),
    ]
    queue_name = "clipscast_tasks"
    health_check_interval = 30

    # Redis settings from environment
    redis_settings = arq_redis_settings(config)

    # Retry settings
    max_tries = 3  # Retry failed jobs up to 3 times
    job_timeout = 10800  # 3 hour timeout for video processing

    # Worker pool settings. Cron jobs live on CronWorkerSettings so they never
    # take one of these slots or pile up behind a long render.
    import os as _os

    _raw_max_jobs = _os.getenv("VIDEO_WORKER_MAX_JOBS", "").strip()
    max_jobs = (
        max(1, min(8, int(_raw_max_jobs)))
        if _raw_max_jobs.isdigit()
        else max(1, min(4, config.video_job_user_concurrency))
    )
    cron_jobs = []

    on_job_start = on_video_job_begin
    on_job_end = host_jobs.record_job_end

    on_startup = on_worker_startup
    on_shutdown = on_worker_shutdown
