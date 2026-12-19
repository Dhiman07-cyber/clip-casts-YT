"""Unit tests for publication/retry media protection and deletion-root safety."""

from __future__ import annotations

from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest

from src.repositories.media_repository import queue_delete
from src.workers.media_cleanup import (
    PUBLICATION_MEDIA_RETENTION_STATUSES,
    reference_index,
    referenced,
)


class ScriptedDb:
    """Database stub answering reference_index queries by SQL fragment."""

    def __init__(self, *, pub_rows=None, source_rows=None, clip_rows=None):
        self.pub_rows = pub_rows or []
        self.source_rows = source_rows or []
        self.clip_rows = clip_rows or []
        self.calls = []

    async def execute(self, stmt, params=None):
        sql = str(stmt)
        self.calls.append((sql, params))
        if "FROM youtube_publication_items" in sql:
            rows = self.pub_rows
        elif "FROM generated_clips" in sql:
            rows = self.clip_rows
        elif "JOIN tasks t ON t.source_id = s.id" in sql:
            rows = self.source_rows
        else:
            rows = []

        result = MagicMock()
        result.__iter__ = lambda _self: iter(rows)
        result.first = lambda: None
        result.scalar = lambda: False
        return result

    @asynccontextmanager
    async def begin_nested(self):
        yield


def _storage(tmp_path):
    return SimpleNamespace(config=SimpleNamespace(temp_dir=str(tmp_path)))


@pytest.mark.asyncio
async def test_reference_index_keeps_retryable_publication_source_without_clip_row(tmp_path):
    storage = _storage(tmp_path)
    source_path = str(tmp_path / "clips" / "retry-needed.mp4")
    db = ScriptedDb(
        pub_rows=[
            SimpleNamespace(
                clip_id="clip-retry-1",
                source_file_path=source_path,
                file_path=None,
            )
        ]
    )

    index = await reference_index(db, storage)

    assert source_path in index["clips"]
    assert "clip-retry-1" in index["active_pub_clip_ids"]
    for status in (
        "draft",
        "queued",
        "uploading",
        "paused",
        "failed",
        "cancelled",
        "connection_expired",
        "needs_attention",
    ):
        assert status in PUBLICATION_MEDIA_RETENTION_STATUSES
    pub_query = next(
        (sql, params)
        for sql, params in db.calls
        if "FROM youtube_publication_items" in sql
    )
    assert "y.source_file_path" in pub_query[0]
    assert set(PUBLICATION_MEDIA_RETENTION_STATUSES) <= set(pub_query[1]["statuses"])

    # Orphan scans and drain_deletions consult this index; the publication source is protected.
    assert await referenced(db, source_path, storage, index=index) is True


@pytest.mark.asyncio
async def test_direct_referenced_query_protects_publication_and_keeps_parameters(tmp_path):
    storage = _storage(tmp_path)
    source_path = str(tmp_path / "clips" / "queued.mp4")
    db = ScriptedDb()
    result = MagicMock()
    result.scalar = lambda: True
    db.execute = _capture_execute(db, result)

    protected = await referenced(db, source_path, storage)

    assert protected is True
    sql, params = db.calls[0]
    assert "FROM youtube_publication_items y" in sql
    assert "y.source_file_path = :path" in sql
    assert params["path"] == source_path
    assert "queued" in params["pub_statuses"]
    assert "failed" in params["pub_statuses"]
    assert "needs_attention" in params["pub_statuses"]
    assert "connection_expired" in params["pub_statuses"]

    result.scalar = lambda: False
    assert await referenced(db, source_path, storage) is False


def _capture_execute(db, result):
    async def execute(stmt, params=None):
        db.calls.append((str(stmt), params))
        return result

    return execute


@pytest.mark.asyncio
async def test_shared_upload_source_is_protected_while_referenced(tmp_path):
    storage = _storage(tmp_path)
    uploaded = tmp_path / "uploads" / "shared.mp4"
    uploaded.parent.mkdir(parents=True)
    uploaded.write_bytes(b"original")
    db = ScriptedDb(source_rows=[SimpleNamespace(url="upload://shared.mp4", type="video_url")])
    index = await reference_index(db, storage)

    assert "upload://shared.mp4" in index["sources"]
    assert await referenced(db, str(uploaded), storage, index=index) is True
    index["sources"].clear()
    assert await referenced(db, str(uploaded), storage, index=index) is False


@pytest.mark.asyncio
async def test_queue_delete_refuses_paths_outside_application_storage(tmp_path, monkeypatch):
    root = tmp_path / "temp-storage"
    root.mkdir()
    outside = tmp_path / "user-documents" / "important.mp4"

    class FakeStorage:
        config = SimpleNamespace(temp_dir=str(root))

    monkeypatch.setattr("src.repositories.media_repository.MediaStorage", FakeStorage)
    monkeypatch.setattr("src.repositories.media_repository.volume_id", lambda _: "vol-test")

    db = SimpleNamespace(info={}, calls=[])

    async def execute(stmt, params=None):
        db.calls.append((str(stmt), params))

    db.execute = execute

    await queue_delete(db, str(outside))
    assert db.calls == []

    inside = root / "clips" / "deletable.mp4"
    await queue_delete(db, str(inside))
    assert len(db.calls) == 1
    sql, params = db.calls[0]
    assert "ON CONFLICT (file_path) DO UPDATE" in sql
    assert params["path"] == str(inside.resolve())
    assert params["prefix"] is False
    assert params["volume"] == "vol-test"
    assert params["hold"] is None
