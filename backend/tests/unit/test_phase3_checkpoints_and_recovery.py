from __future__ import annotations

from contextlib import asynccontextmanager
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest

from src.repositories.task_repository import TaskRepository
from src.services.task_service import (
    _checkpoint_name_for_patch,
    _classify_pipeline_error,
    _classify_stage_and_checkpoint,
)
from src.services.video_service import VideoService
from src.workers import tasks as worker_tasks


def test_validate_media_artifact_handles_missing_and_empty_files(tmp_path):
    missing = tmp_path / "missing.mp4"
    ok_missing, reason_missing = VideoService.validate_media_artifact(missing)
    assert not ok_missing
    assert "not exist" in reason_missing

    empty = tmp_path / "empty.mp4"
    empty.write_bytes(b"")
    ok_empty, reason_empty = VideoService.validate_media_artifact(empty)
    assert not ok_empty
    assert "empty" in reason_empty

    valid = tmp_path / "valid.mp4"
    valid.write_bytes(b"0123456789")
    ok_valid, reason_valid = VideoService.validate_media_artifact(valid)
    assert ok_valid
    assert reason_valid == "ok"


def test_validate_media_artifact_ffprobe_failure_and_success(monkeypatch, tmp_path):
    media = tmp_path / "probe.mp4"
    media.write_bytes(b"x" * 2048)

    monkeypatch.setattr(VideoService, "_get_file_duration", staticmethod(lambda _p: 0.0))
    ok_bad, reason_bad = VideoService.validate_media_artifact(media, require_ffprobe=True)
    assert not ok_bad
    assert "duration" in reason_bad

    monkeypatch.setattr(VideoService, "_get_file_duration", staticmethod(lambda _p: 15.2))
    ok_good, _ = VideoService.validate_media_artifact(media, require_ffprobe=True)
    assert ok_good


def test_stage_and_error_classification_helpers():
    assert _classify_stage_and_checkpoint("completed", 100, "Complete!") == (
        "completed",
        "output_validated",
    )
    assert _classify_stage_and_checkpoint("error", 0, "Boom") == ("failed", None)
    assert _classify_stage_and_checkpoint("cancelled", 0, "Cancelled") == ("cancelled", None)
    assert _classify_stage_and_checkpoint(
        "processing",
        22,
        "Downloading source video",
        details={"stage": "downloading"},
    ) == ("downloading", None)
    assert _classify_stage_and_checkpoint("processing", 40, "Transcribing audio") == (
        "transcribing",
        None,
    )
    assert _checkpoint_name_for_patch({"transcript": "hi"}) == "transcript_completed"
    assert _checkpoint_name_for_patch({"completed_positions": [1, 2]}) == "clip_rendered"
    assert _classify_pipeline_error(RuntimeError("Video unavailable"), "task_error") == "permanent"
    assert _classify_pipeline_error(OSError("Connection reset"), "download_error") == "transient"
    assert _classify_pipeline_error(RuntimeError("cancelled"), "cancelled") == "cancelled"


@pytest.mark.asyncio
async def test_update_task_runtime_stage_falls_back_on_missing_column():
    db = MagicMock()
    db.commit = AsyncMock()
    db.in_transaction = MagicMock(return_value=True)

    @asynccontextmanager
    async def nested():
        yield

    db.begin_nested = nested
    sql_error = RuntimeError("missing col")
    sql_error.orig = SimpleNamespace(sqlstate="42703")

    calls = []

    async def fake_execute(stmt, params):
        calls.append((str(stmt), params))
        if len(calls) == 1:
            raise sql_error
        return SimpleNamespace()

    db.execute = fake_execute

    await TaskRepository.update_task_runtime_stage(
        db,
        "task-1",
        processing_stage="downloading",
        touch_heartbeat=True,
    )
    assert len(calls) == 2
    assert "updated_at = NOW()" in calls[1][0]


@pytest.mark.asyncio
async def test_requeue_recovered_task_auto_resumes_from_checkpoint(monkeypatch):
    enqueued = []

    async def fake_enqueue(*args, **kwargs):
        enqueued.append((args, kwargs))
        return kwargs.get("_job_id", "job-1")

    monkeypatch.setattr("src.workers.job_queue.JobQueue.enqueue_processing_job", fake_enqueue)
    monkeypatch.setattr(
        "src.workers.video_admission.release_video_slot",
        AsyncMock(),
    )
    monkeypatch.setattr(
        "src.workers.video_admission.wake_next_video_jobs",
        AsyncMock(),
    )
    monkeypatch.setattr(TaskRepository, "load_source_metadata", AsyncMock(return_value={"clip_length": "30-60"}))
    monkeypatch.setattr(TaskRepository, "update_task_status", AsyncMock(return_value=True))
    monkeypatch.setattr(TaskRepository, "update_task_runtime_stage", AsyncMock())

    db = AsyncMock()
    redis = AsyncMock()
    redis.get = AsyncMock(return_value=None)
    redis.setex = AsyncMock()
    redis.publish = AsyncMock()

    task = {
        "id": "task-recover-1",
        "user_id": "user-1",
        "status": "processing",
        "progress": 55,
        "retry_count": 1,
        "source_url": "https://www.youtube.com/watch?v=demo1234567",
        "source_type": "youtube",
        "processing_mode": "fast",
    }

    outcome = await worker_tasks._requeue_recovered_task(db, redis, task, reason="worker_restart")
    assert outcome == "requeued"
    assert len(enqueued) == 1
    assert enqueued[0][0][2] == "task-recover-1"
    TaskRepository.update_task_runtime_stage.assert_awaited_once()
    assert TaskRepository.update_task_runtime_stage.await_args.kwargs["increment_retry"] is True


@pytest.mark.asyncio
async def test_requeue_recovered_task_respects_retry_ceiling(monkeypatch):
    monkeypatch.setattr(
        "src.workers.video_admission.release_video_slot",
        AsyncMock(),
    )
    monkeypatch.setattr(
        "src.workers.video_admission.wake_next_video_jobs",
        AsyncMock(),
    )
    monkeypatch.setattr(TaskRepository, "load_source_metadata", AsyncMock(return_value={}))
    update_status = AsyncMock(return_value=True)
    monkeypatch.setattr(TaskRepository, "update_task_status", update_status)
    monkeypatch.setattr(TaskRepository, "update_task_runtime_stage", AsyncMock())

    db = AsyncMock()
    redis = AsyncMock()
    redis.get = AsyncMock(return_value=None)
    redis.setex = AsyncMock()
    redis.publish = AsyncMock()

    task = {
        "id": "task-recover-max",
        "user_id": "user-1",
        "status": "processing",
        "progress": 60,
        "retry_count": worker_tasks.MAX_AUTO_RECOVERY_RETRIES,
        "source_url": "https://www.youtube.com/watch?v=demo1234567",
        "source_type": "youtube",
    }

    outcome = await worker_tasks._requeue_recovered_task(db, redis, task, reason="worker_restart")
    assert outcome == "error"
    assert update_status.await_args.args[2] == "error"


@pytest.mark.asyncio
async def test_sweep_stalled_tasks_dedupes_via_redis_lock(monkeypatch):
    stalled_rows = [
        {"id": "task-1", "user_id": "user-1", "status": "processing"},
        {"id": "task-2", "user_id": "user-1", "status": "processing"},
    ]

    class FakeSessionCtx:
        async def __aenter__(self):
            return AsyncMock()

        async def __aexit__(self, *_a):
            return False

    monkeypatch.setattr("src.database.AsyncSessionLocal", lambda: FakeSessionCtx())
    monkeypatch.setattr(
        TaskRepository,
        "find_stalled_processing_tasks",
        AsyncMock(return_value=stalled_rows),
    )
    monkeypatch.setattr(
        TaskRepository,
        "find_stale_queued_tasks",
        AsyncMock(return_value=[]),
    )
    requeue_mock = AsyncMock(return_value="requeued")
    monkeypatch.setattr("src.workers.watchdog._requeue_recovered_task", requeue_mock)

    redis = AsyncMock()
    # First task acquires lock, second already locked
    redis.set = AsyncMock(side_effect=[True, False])

    summary = await worker_tasks.sweep_stalled_tasks({"redis": redis})
    assert summary == {
        "checked": 2,
        "requeued": 1,
        "errors": 0,
        "queued_checked": 0,
        "queued_expired": 0,
    }
    requeue_mock.assert_awaited_once()


@pytest.mark.asyncio
async def test_sweep_stalled_tasks_clears_queued_task_without_job(monkeypatch):
    queued_rows = [
        {
            "id": "task-queued",
            "user_id": "user-1",
            "team_id": None,
            "processing_job_id": "task-queued:abc123",
            "age_seconds": 3600,
        }
    ]

    class FakeSessionCtx:
        async def __aenter__(self):
            return AsyncMock()

        async def __aexit__(self, *_a):
            return False

    monkeypatch.setattr("src.database.AsyncSessionLocal", lambda: FakeSessionCtx())
    monkeypatch.setattr(
        TaskRepository,
        "find_stalled_processing_tasks",
        AsyncMock(return_value=[]),
    )
    monkeypatch.setattr(
        TaskRepository,
        "find_stale_queued_tasks",
        AsyncMock(return_value=queued_rows),
    )
    update_status = AsyncMock(return_value=True)
    monkeypatch.setattr(TaskRepository, "update_task_status", update_status)
    release = AsyncMock()
    wake = AsyncMock()
    monkeypatch.setattr("src.workers.video_admission.release_video_slot", release)
    monkeypatch.setattr("src.workers.video_admission.wake_next_video_jobs", wake)

    redis = AsyncMock()
    redis.exists = AsyncMock(return_value=0)
    redis.set = AsyncMock(return_value=True)

    summary = await worker_tasks.sweep_stalled_tasks({"redis": redis})
    assert summary["queued_checked"] == 1
    assert summary["queued_expired"] == 1
    update_status.assert_awaited_once()
    assert update_status.await_args.args[2] == "error"
    assert update_status.await_args.kwargs["expected_statuses"] == ["queued"]
    release.assert_awaited_once()
    wake.assert_awaited_once()


@pytest.mark.asyncio
async def test_sweep_stalled_tasks_keeps_queued_task_with_live_job(monkeypatch):
    queued_rows = [
        {
            "id": "task-queued",
            "user_id": "user-1",
            "team_id": None,
            "processing_job_id": "task-queued:abc123",
            "age_seconds": 3600,
        }
    ]

    class FakeSessionCtx:
        async def __aenter__(self):
            return AsyncMock()

        async def __aexit__(self, *_a):
            return False

    monkeypatch.setattr("src.database.AsyncSessionLocal", lambda: FakeSessionCtx())
    monkeypatch.setattr(
        TaskRepository,
        "find_stalled_processing_tasks",
        AsyncMock(return_value=[]),
    )
    monkeypatch.setattr(
        TaskRepository,
        "find_stale_queued_tasks",
        AsyncMock(return_value=queued_rows),
    )
    update_status = AsyncMock(return_value=True)
    monkeypatch.setattr(TaskRepository, "update_task_status", update_status)

    redis = AsyncMock()
    redis.exists = AsyncMock(return_value=1)

    summary = await worker_tasks.sweep_stalled_tasks({"redis": redis})
    assert summary["queued_checked"] == 1
    assert summary["queued_expired"] == 0
    update_status.assert_not_awaited()

