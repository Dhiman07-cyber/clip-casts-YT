from __future__ import annotations

from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest

from src.services.task_service import TaskService
from src.workers.media_cleanup import (
    local_orphan_candidates,
    reconcile_storage_audit,
    referenced,
    summarize_storage_usage,
)


def _dummy_storage(temp_dir):
    config = SimpleNamespace(
        temp_dir=str(temp_dir),
        media_orphan_grace_seconds=60,
    )
    return SimpleNamespace(
        config=config,
        enabled=False,
        bucket=None,
        delete=MagicMock(),
    )


def test_local_orphan_candidates_includes_old_youtube_cache_and_skips_fresh(tmp_path):
    old_vid = tmp_path / "youtube-cache" / "dQw4w9WgXcQ"
    old_vid.mkdir(parents=True)
    old_file = old_vid / "audio.m4a"
    old_file.write_bytes(b"audio")

    fresh_vid = tmp_path / "youtube-cache" / "abcdefghijk"
    fresh_vid.mkdir(parents=True)
    fresh_file = fresh_vid / "audio.m4a"
    fresh_file.write_bytes(b"fresh")

    import os
    import time

    old_ts = time.time() - 3600
    os.utime(old_file, (old_ts, old_ts))
    os.utime(old_vid, (old_ts, old_ts))

    storage = _dummy_storage(tmp_path)
    candidates = list(local_orphan_candidates(storage))
    assert (str(old_vid), True) in candidates
    assert (str(fresh_vid), True) not in candidates


@pytest.mark.asyncio
async def test_summarize_and_reconcile_storage_audit_dry_run_vs_apply(tmp_path):
    clips_dir = tmp_path / "clips"
    clips_dir.mkdir(parents=True)
    orphan_clip = clips_dir / "orphan_clip.mp4"
    orphan_clip.write_bytes(b"1234567890")
    live_clip = clips_dir / "live_clip.mp4"
    live_clip.write_bytes(b"abcdefghij")

    import os
    import time

    old_ts = time.time() - 3600
    os.utime(orphan_clip, (old_ts, old_ts))
    os.utime(live_clip, (old_ts, old_ts))

    usage = await summarize_storage_usage(str(tmp_path))
    assert usage["categories"]["clips"]["bytes"] == 20
    assert usage["categories"]["clips"]["files"] == 2
    assert usage["managed_bytes"] >= 20

    storage = _dummy_storage(tmp_path)

    db = MagicMock()
    db.commit = AsyncMock()
    db.rollback = AsyncMock()

    @asynccontextmanager
    async def nested():
        yield

    db.begin_nested = nested

    executed_sql = []

    # Mock index/referenced queries inside reconcile_storage_audit
    async def fake_execute(stmt, params=None):
        sql = str(stmt)
        executed_sql.append(sql)
        res = MagicMock()
        if "FROM generated_clips" in sql and "SELECT id, task_id" in sql:
            res.__iter__ = lambda _s: iter([
                SimpleNamespace(
                    id="c1",
                    task_id="t1",
                    filename="live_clip.mp4",
                    file_path=str(live_clip),
                )
            ])
            return res
        if "FROM media_deletions" in sql:
            res.scalar = lambda: 0
            return res
        res.__iter__ = lambda _s: iter([])
        res.scalar = lambda: 0
        res.first = lambda: None
        return res

    db.execute = fake_execute

    report = await reconcile_storage_audit(db, storage, apply=False)
    assert report["dry_run"] is True
    assert report["orphan_count"] == 1
    assert report["orphans"][0]["reference"] == str(orphan_clip)
    assert report["reclaimable_bytes"] == 10
    # Dry-run only reports; it never enqueues deletion rows or touches media.
    assert not any("INSERT INTO media_deletions" in sql for sql in executed_sql)
    assert orphan_clip.exists() and live_clip.exists()


def test_cleanup_source_video_respects_retain_policy(tmp_path):
    src = tmp_path / "demo1234567.mp4"
    src.write_bytes(b"video-data")

    TaskService._cleanup_source_video(
        src,
        "youtube",
        "https://www.youtube.com/watch?v=demo1234567",
        retain_source=True,
    )
    assert src.exists()


@pytest.mark.asyncio
async def test_referenced_checks_youtube_cache_video_id(tmp_path):
    cache_dir = tmp_path / "youtube-cache" / "demo1234567"
    cache_dir.mkdir(parents=True)
    storage = _dummy_storage(tmp_path)
    idx = {
        "editors": set(),
        "videos": {"demo1234567"},
        "clips": set(),
        "sources": set(),
        "storage": set(),
        "active_pub_clip_ids": set(),
    }
    assert await referenced(AsyncMock(), str(cache_dir), storage, index=idx) is True
    idx["videos"].clear()
    assert await referenced(AsyncMock(), str(cache_dir), storage, index=idx) is False

