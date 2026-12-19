from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest

from src.config import Config
from src.media.ffmpeg import resolve_ffmpeg_filter_threads, resolve_ffmpeg_threads
from src.services.preferences_service import build_resource_summary
from src.services.task_service import TaskService


def test_config_defaults_are_conservative_for_4core_8gb(monkeypatch):
    for key in (
        "VIDEO_JOB_USER_CONCURRENCY",
        "VIDEO_JOB_TEAM_CONCURRENCY",
        "CLIP_RENDER_CONCURRENCY",
        "FASTER_WHISPER_CPU_THREADS",
    ):
        monkeypatch.delenv(key, raising=False)
    cfg = Config()
    assert cfg.video_job_user_concurrency == 1
    assert cfg.video_job_team_concurrency == 1
    assert cfg.clip_render_concurrency == 1
    assert cfg.faster_whisper_cpu_threads == 2


def test_ffmpeg_thread_helpers_respect_env_and_cap(monkeypatch):
    monkeypatch.setenv("FFMPEG_FILTER_THREADS", "1")
    assert resolve_ffmpeg_filter_threads() == 1
    assert resolve_ffmpeg_threads() >= 1


def test_cleanup_source_video_preserves_shared_source_and_cleans_temp_audio(tmp_path):
    vid_dir = tmp_path / "youtube-cache" / "abc12345678"
    vid_dir.mkdir(parents=True)
    video_file = vid_dir / "full.mp4"
    video_file.write_bytes(b"video")
    audio_sidecar = vid_dir / "full.transcription.mp3"
    audio_sidecar.write_bytes(b"audio")
    transcript_cache = vid_dir / "full.transcript_cache.json"
    transcript_cache.write_text('{"words": []}', encoding="utf-8")

    # Shared active task: keep everything intact
    ok = TaskService._cleanup_source_video(
        video_file,
        "youtube",
        "https://www.youtube.com/watch?v=abc12345678",
        retain_source=False,
        shared_active=True,
        remove_cache_media=True,
    )
    assert ok is True
    assert video_file.exists()
    assert audio_sidecar.exists()

    # Retained source: delete temporary audio sidecar, keep video
    ok = TaskService._cleanup_source_video(
        video_file,
        "youtube",
        "https://www.youtube.com/watch?v=abc12345678",
        retain_source=True,
        shared_active=False,
        remove_cache_media=False,
    )
    assert ok is True
    assert video_file.exists()
    assert not audio_sidecar.exists()

    # Completed non-retained source: remove cached media, keep transcript cache
    ok = TaskService._cleanup_source_video(
        video_file,
        "youtube",
        "https://www.youtube.com/watch?v=abc12345678",
        retain_source=False,
        shared_active=False,
        remove_cache_media=True,
    )
    assert ok is True
    assert not video_file.exists()
    assert transcript_cache.exists()


@pytest.mark.asyncio
async def test_build_resource_summary_reports_pipeline_and_cleanup_status(tmp_path):
    cfg = Config()
    cfg.temp_dir = str(tmp_path)
    summary = await build_resource_summary(db=None, config=cfg)
    assert "hardware" in summary
    assert "pipeline" in summary
    assert summary["pipeline"]["active_jobs"] == 0
    assert summary["storage"]["cleanup_status"] == "complete"
    assert isinstance(summary["warnings"], list)


@pytest.mark.asyncio
async def test_delete_task_prunes_checkpoints_before_removing_the_task():
    service = TaskService.__new__(TaskService)
    service.db = object()
    order = []

    async def delete_clips(_db, _task_id):
        order.append("delete_clips")

    async def prune_completed(_db, _task_id):
        order.append("prune_checkpoints")

    async def delete_task(_db, _task_id):
        order.append("delete_task")

    service.task_repo = SimpleNamespace(
        get_task_by_id=AsyncMock(return_value={"id": "task-1", "source_url": None}),
        delete_task=AsyncMock(side_effect=delete_task),
    )
    service.clip_repo = SimpleNamespace(
        delete_clips_by_task=AsyncMock(side_effect=delete_clips)
    )
    service.checkpoint_repo = SimpleNamespace(
        prune_completed=AsyncMock(side_effect=prune_completed)
    )

    await TaskService.delete_task.__wrapped__(service, "task-1")

    assert order == ["delete_clips", "prune_checkpoints", "delete_task"]
    service.checkpoint_repo.prune_completed.assert_awaited_once_with(service.db, "task-1")
    service.task_repo.delete_task.assert_awaited_once_with(service.db, "task-1")
