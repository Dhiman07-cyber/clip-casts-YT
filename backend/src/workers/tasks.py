"""
Worker tasks - background jobs processed by arq workers.
"""

import logging
from typing import Dict, Any, Optional
import json
from arq import Retry
from arq.worker import func
from ..repositories.task_run_guard import TaskRunBusy
from ..youtube_proxy_trial import run_trial_job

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
        try:
            global _ACTIVE_VIDEO_TASKS
            _ACTIVE_VIDEO_TASKS += 1
            _counted_active = True
            # Progress callback
            async def update_progress(
                percent: int, message: str, status: str = "processing"
            ):
                await progress.update(percent, message, status)
                logger.info(f"Task {task_id}: {percent}% - {message}")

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


async def _social_service(db):
    from ..runtime_settings import load_runtime_settings_cache
    from ..services.social_service import SocialService

    await load_runtime_settings_cache(db)
    return SocialService(db)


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


async def sync_youtube_publications(ctx: Dict[str, Any]) -> Dict[str, Any]:
    """Cron: sync processing/scheduled YouTube items and sweep stale uploads."""
    from ..database import AsyncSessionLocal
    from ..runtime_settings import load_runtime_settings_cache
    from ..services.youtube_publisher_service import YouTubePublisherService

    async with AsyncSessionLocal() as db:
        await load_runtime_settings_cache(db)
        return await YouTubePublisherService(db).sync_active_publications()


async def dispatch_scheduled_social_posts(ctx: Dict[str, Any]) -> Dict[str, Any]:
    """Cron: move due scheduled posts onto the publish queue."""
    from ..database import AsyncSessionLocal

    async with AsyncSessionLocal() as db:
        service = await _social_service(db)
        dispatched = await service.dispatch_scheduled_posts()
        resolved = await service.resolve_pending_posts()
        # Covers workers that crashed or were cancelled mid-upload.
        swept = await service.sweep_stale_publishing()
    return {
        "dispatched": len(dispatched),
        "pending_checked": resolved,
        "stale_failed": len(swept),
    }


UNLOCKS_PER_RUN = 50


async def advance_live_sessions(ctx: Dict[str, Any]) -> Dict[str, Any]:
    """Cron: add the next part to every continuous live session that is due (live_sessions.py)."""
    from ..live_sessions import advance_live_sessions as advance

    return await advance()


async def unlock_paid_previews(ctx: Dict[str, Any]) -> Dict[str, Any]:
    """Cron: unlock free previews whose owner asked to before checkout, once the plan is active.

    The page that came back from checkout usually does this first; this covers a closed tab, an
    App Store purchase finishing in the background, and a webhook that landed late.
    """
    from sqlalchemy import text

    from ..api.routes.tasks import unlock_requested_preview
    from ..database import AsyncSessionLocal
    from ..services.billing_service import grants_paid_access

    async with AsyncSessionLocal() as db:
        pending = (
            await db.execute(
                text(
                    """
                    SELECT t.id, u.plan, u.subscription_status, u.subscription_provider
                    FROM tasks t JOIN users u ON u.id = t.user_id
                    WHERE t.preview IS NOT NULL
                      AND t.preview ? 'unlock_requested_at'
                      AND NOT t.preview ? 'unlocked_at'
                      AND t.status = 'completed'
                      AND (t.preview->>'unlock_requested_at')::timestamptz > NOW() - INTERVAL '14 days'
                    ORDER BY (t.preview->>'unlock_requested_at')::timestamptz ASC
                    """
                )
            )
        ).fetchall()
        await db.commit()
    # Most people who ask never pay. Only owners with a plan are tried, oldest first, so a buyer is never
    # stuck behind a page of requests that will never unlock.
    rows = [
        row for row in pending
        if grants_paid_access(row.plan, row.subscription_status, row.subscription_provider)
    ][:UNLOCKS_PER_RUN]
    unlocked = 0
    for row in rows:
        async with AsyncSessionLocal() as db:
            try:
                if await unlock_requested_preview(db, str(row.id)):
                    unlocked += 1
            except Exception:  # noqa: BLE001 - one preview must not stop the others
                logger.exception("Could not unlock preview %s", row.id)
    return {"pending": len(pending), "checked": len(rows), "unlocked": unlocked}


async def refresh_social_metrics(ctx: Dict[str, Any]) -> Dict[str, Any]:
    """Cron: pull fresh audience metrics for recently published posts."""
    from ..database import AsyncSessionLocal
    from ..repositories.social_repository import SocialRepository

    async with AsyncSessionLocal() as db:
        service = await _social_service(db)
        refreshed = await service.refresh_due_metrics()
        purged = await SocialRepository.purge_expired_oauth_states(db)
    return {"refreshed": refreshed, "purged_oauth_states": purged}


async def enforce_youtube_data_retention(ctx: Dict[str, Any]) -> Dict[str, Any]:
    """Cron: refresh stored YouTube API data or delete it (docs/youtube-data-retention.md)."""
    from ..database import AsyncSessionLocal
    from ..services.youtube_data_retention import run_youtube_data_retention

    async with AsyncSessionLocal() as db:
        return await run_youtube_data_retention(db, social=await _social_service(db))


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


async def _recover_interrupted_host_jobs(redis) -> None:
    """Fail tasks stranded in 'processing' if the prior worker process on this host died."""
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
    from .progress import ProgressTracker
    from .video_admission import release_video_slot, wake_next_video_jobs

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
                updated = await TaskRepository.update_task_status(
                    db,
                    tid,
                    "error",
                    progress=int(task.get("progress") or 0),
                    progress_message="Worker restarted mid-job; retry to resume from checkpoint.",
                    expected_statuses=["processing"],
                )
                await db.commit()
                if updated:
                    logger.warning("Recovered interrupted task %s after worker restart", tid)
                    await ProgressTracker(redis, tid).error(
                        "Worker restarted mid-job; retry to resume from checkpoint."
                    )
                    uid = task.get("user_id")
                    team_id = task.get("team_id")
                    if uid:
                        await release_video_slot(redis, uid, tid, team_id=team_id)
                        await wake_next_video_jobs(db, redis, uid, team_id=team_id)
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
        else max(2, min(4, config.video_job_user_concurrency))
    )
    cron_jobs = []

    on_job_start = on_video_job_begin
    on_job_end = host_jobs.record_job_end

    on_startup = on_worker_startup
    on_shutdown = on_worker_shutdown
