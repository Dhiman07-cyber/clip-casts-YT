"""Stale-task watchdog shared by the video worker and the cron scheduler.

The cron process imports this module on startup, so it deliberately avoids
the video pipeline's heavy imports: every service it needs is imported inside
the function that uses it.
"""

from __future__ import annotations

import logging
from typing import Any, Dict

logger = logging.getLogger(__name__)

MAX_AUTO_RECOVERY_RETRIES = 3


async def _requeue_recovered_task(
    db,
    redis,
    task: Dict[str, Any],
    *,
    reason: str = "worker_restart",
) -> str:
    """Safely re-enqueue a recoverable processing task or fall back to error state."""
    import secrets
    from ..repositories.task_repository import TaskRepository
    from ..clip_cleanup import normalize_clip_cleanup_settings
    from ..clip_duration import normalize_clip_length
    from .job_queue import JobQueue
    from .progress import ProgressTracker
    from .video_admission import release_video_slot, wake_next_video_jobs

    tid = str(task["id"])
    uid = task.get("user_id")
    team_id = task.get("team_id")

    if hasattr(redis, "get") and await redis.get(f"task_cancel:{tid}"):
        await TaskRepository.update_task_status(
            db,
            tid,
            "cancelled",
            progress=int(task.get("progress") or 0),
            progress_message="Cancelled by user",
            expected_statuses=["processing", "queued"],
        )
        await TaskRepository.update_task_runtime_stage(
            db,
            tid,
            processing_stage="cancelled",
            error_classification="cancelled",
        )
        await db.commit()
        if uid:
            await release_video_slot(redis, uid, tid, team_id=team_id)
            await wake_next_video_jobs(db, redis, uid, team_id=team_id)
        return "cancelled"

    retry_count = int(task.get("retry_count") or 0)
    source_url = task.get("source_url")
    source_type = task.get("source_type")
    metadata = await TaskRepository.load_source_metadata(db, tid)
    if not source_url:
        source_url = metadata.get("url")
    if not source_type:
        source_type = metadata.get("source_type")

    if retry_count < MAX_AUTO_RECOVERY_RETRIES and source_url and source_type and uid:
        output_format = metadata.get("output_format") or "vertical"
        add_subtitles = metadata.get("add_subtitles", True)
        if not isinstance(add_subtitles, bool):
            add_subtitles = True
        cleanup_settings = normalize_clip_cleanup_settings(
            metadata.get("cut_long_pauses"),
            metadata.get("pause_threshold_ms"),
            metadata.get("remove_filler_words"),
            metadata.get("filtered_words"),
        )
        processing_mode = task.get("processing_mode") or "fast"
        processing_job_id = f"{tid}:{secrets.token_hex(16)}"
        resume_msg = (
            "Worker restarted; automatically resuming from last checkpoint..."
            if reason == "worker_restart"
            else "Recovered stalled job; automatically resuming from last checkpoint..."
        )
        updated = await TaskRepository.update_task_status(
            db,
            tid,
            "queued",
            progress=int(task.get("progress") or 0),
            progress_message=resume_msg,
            expected_statuses=["processing"],
        )
        if updated:
            await TaskRepository.update_task_runtime_stage(
                db,
                tid,
                processing_stage="retrying",
                increment_retry=True,
                error_classification="transient",
                touch_heartbeat=True,
            )
            await db.commit()
            if uid:
                await release_video_slot(redis, uid, tid, team_id=team_id)
            try:
                await JobQueue.enqueue_processing_job(
                    "process_video_task",
                    processing_mode,
                    tid,
                    source_url,
                    source_type,
                    uid,
                    task.get("font_family"),
                    task.get("font_size"),
                    task.get("font_color"),
                    task.get("caption_template") or "default",
                    processing_mode,
                    output_format,
                    add_subtitles,
                    cleanup_settings,
                    normalize_clip_length(metadata.get("clip_length")),
                    _job_id=processing_job_id,
                )
                await ProgressTracker(redis, tid).update(
                    int(task.get("progress") or 0),
                    resume_msg,
                    "queued",
                    details={"stage": "retrying"},
                )
                logger.warning("Auto-requeued interrupted task %s (attempt %d/%d)", tid, retry_count + 1, MAX_AUTO_RECOVERY_RETRIES)
                return "requeued"
            except Exception:
                logger.exception("Auto-requeue enqueue failed for task %s; marking recoverable error", tid)

    fail_msg = "Worker restarted mid-job; retry to resume from checkpoint."
    updated = await TaskRepository.update_task_status(
        db,
        tid,
        "error",
        progress=int(task.get("progress") or 0),
        progress_message=fail_msg,
        expected_statuses=["processing"],
    )
    await TaskRepository.update_task_runtime_stage(
        db,
        tid,
        processing_stage="failed",
        error_classification="transient",
    )
    await db.commit()
    if updated:
        logger.warning("Marked interrupted task %s as error after recovery check", tid)
        await ProgressTracker(redis, tid).error(fail_msg)
        if uid:
            await release_video_slot(redis, uid, tid, team_id=team_id)
            await wake_next_video_jobs(db, redis, uid, team_id=team_id)
    return "error"


async def sweep_stalled_tasks(ctx: Dict[str, Any]) -> Dict[str, Any]:
    """Recover or fail tasks whose worker died, and clear orphaned queue reservations."""
    from arq.constants import expires_extra_ms, in_progress_key_prefix, job_key_prefix

    from ..config import get_config
    from ..database import AsyncSessionLocal
    from ..repositories.task_repository import TaskRepository
    from .progress import ProgressTracker
    from .video_admission import release_video_slot, wake_next_video_jobs

    config = get_config()
    recovered = 0
    errors = 0
    queued_expired = 0
    queued_message = "The queued job is no longer available. Please retry this generation."
    redis = ctx["redis"]
    async with AsyncSessionLocal() as db:
        stalled = await TaskRepository.find_stalled_processing_tasks(db, default_stale_seconds=600)
        for task in stalled:
            tid = str(task.get("id") or "")
            if not tid:
                continue
            lock_key = f"stall_recover:{tid}"
            acquired = True
            if hasattr(redis, "set"):
                try:
                    acquired = bool(await redis.set(lock_key, "1", nx=True, ex=120))
                except Exception:
                    acquired = True
            if not acquired:
                continue
            try:
                outcome = await _requeue_recovered_task(db, redis, task, reason="stalled")
                if outcome == "requeued":
                    recovered += 1
                else:
                    errors += 1
            except Exception:
                logger.exception("Failed stalled-task watchdog recovery for %s", tid)
                errors += 1

        # A queued reservation can outlive its ARQ job (a dropped enqueue, a
        # Redis restart, or a result that expired before the job ran). Without
        # this sweep it waits forever and keeps its concurrency slot, so the
        # account's next video never starts.
        queued_after = max(180, int(config.queued_task_timeout_seconds))
        stale_queued = await TaskRepository.find_stale_queued_tasks(
            db, older_than_seconds=queued_after
        )
        retention_seconds = max(queued_after, expires_extra_ms / 1000)
        for task in stale_queued:
            tid = str(task.get("id") or "")
            if not tid:
                continue
            job_id = task.get("processing_job_id")
            if job_id:
                try:
                    if await redis.exists(
                        job_key_prefix + str(job_id), in_progress_key_prefix + str(job_id)
                    ):
                        continue
                except Exception:
                    logger.debug("Could not verify the queued job for %s", tid, exc_info=True)
                    continue
            elif float(task.get("age_seconds") or 0) < retention_seconds:
                # Reservations from before job ids were tracked keep the full
                # ARQ retention window instead of being cleared at 3 minutes.
                continue
            lock_key = f"stale_queued:{tid}"
            acquired = True
            if hasattr(redis, "set"):
                try:
                    acquired = bool(await redis.set(lock_key, "1", nx=True, ex=300))
                except Exception:
                    acquired = True
            if not acquired:
                continue
            try:
                updated = await TaskRepository.update_task_status(
                    db,
                    tid,
                    "error",
                    progress=0,
                    progress_message=queued_message,
                    expected_statuses=["queued"],
                )
            except Exception:
                logger.exception("Could not clear the stale queued task %s", tid)
                errors += 1
                continue
            if not updated:
                continue
            queued_expired += 1
            logger.warning("Cleared queued task %s: its ARQ job no longer exists", tid)
            user_id = task.get("user_id")
            team_id = task.get("team_id")
            try:
                if user_id:
                    await release_video_slot(redis, user_id, tid, team_id=team_id)
                await ProgressTracker(redis, tid).error(queued_message)
                if user_id:
                    await wake_next_video_jobs(db, redis, user_id, team_id=team_id)
            except Exception:
                logger.exception("Could not release the slot of stale queued task %s", tid)
    return {
        "checked": len(stalled),
        "requeued": recovered,
        "errors": errors,
        "queued_checked": len(stale_queued),
        "queued_expired": queued_expired,
    }
