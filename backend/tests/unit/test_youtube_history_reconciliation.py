"""Mocked tests for Publishing History reconciliation and status retention."""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from src.services.youtube_publisher_service import (
    STALE_UPLOADING_SECONDS,
    YouTubePublisherService,
)


class FakeRepo:
    def __init__(self, sync_items):
        self.sync_items = sync_items
        self.fail_calls = []
        self.sync_calls = []
        self.channel_calls = []
        self.updates = []
        self.deletes = []

    async def fail_stale_uploading_items(self, _db, **kwargs):
        self.fail_calls.append(kwargs)
        return ["stale-item-1"]

    async def list_items_for_status_sync(self, _db, **kwargs):
        self.sync_calls.append(kwargs)
        return [dict(item) for item in self.sync_items]

    async def get_channel_with_tokens(self, _db, account_id):
        self.channel_calls.append(account_id)
        return {"id": account_id, "status": "active", "revoked_at": None}

    async def update_item_upload_state(self, _db, item_id, **kwargs):
        self.updates.append((item_id, kwargs))

    async def delete_item(self, *_args, **_kwargs):
        self.deletes.append(True)
        raise AssertionError("History reconciliation must never delete publication records")


class FakeProvider:
    is_configured = True

    def __init__(self, statuses):
        self.statuses = statuses
        self.calls = []

    def fetch_videos_status(self, access_token, video_ids):
        self.calls.append((access_token, list(video_ids)))
        return {vid: self.statuses[vid] for vid in video_ids if vid in self.statuses}


class FakeServiceDeps:
    def __init__(self, sync_items, statuses):
        self.repo = FakeRepo(sync_items)
        self.provider = FakeProvider(statuses)
        self.token_calls = []

    async def token(self, channel):
        self.token_calls.append(channel["id"])
        return "mock-access-token"


def _item(item_id, status, publish_mode="scheduled"):
    return {
        "id": item_id,
        "social_account_id": "acct-1",
        "youtube_video_id": f"vid-{item_id}",
        "status": status,
        "publish_mode": publish_mode,
    }


@pytest.mark.asyncio
async def test_reconcile_history_is_scoped_read_only_and_preserves_scheduled_states():
    statuses = {
        "vid-uploaded-scheduled": {
            "status": {"uploadStatus": "processed", "privacyStatus": "private"},
            "processingDetails": {"processingStatus": "succeeded"},
        },
        "vid-uploaded-immediate": {
            "status": {"uploadStatus": "processed", "privacyStatus": "public"},
            "processingDetails": {"processingStatus": "succeeded"},
        },
        "vid-processing": {
            "status": {"uploadStatus": "uploaded", "privacyStatus": "private"},
            "processingDetails": {"processingStatus": "processing"},
        },
        "vid-due-public": {
            "status": {"uploadStatus": "processed", "privacyStatus": "public"},
            "processingDetails": {"processingStatus": "succeeded"},
        },
        "vid-due-private": {
            "status": {"uploadStatus": "processed", "privacyStatus": "private"},
            "processingDetails": {"processingStatus": "succeeded"},
        },
        "vid-failed": {
            "status": {"uploadStatus": "failed", "privacyStatus": "private"},
            "processingDetails": {"processingStatus": "failed"},
        },
    }
    items = [
        _item("uploaded-scheduled", "uploaded", "scheduled"),
        _item("uploaded-immediate", "uploaded", "immediate"),
        _item("processing", "processing", "scheduled"),
        _item("due-public", "scheduled", "scheduled"),
        _item("due-private", "scheduled", "scheduled"),
        _item("failed", "processing", "immediate"),
    ]
    deps = FakeServiceDeps(items, statuses)
    service = YouTubePublisherService(db=object(), provider=deps.provider)
    service.repo = deps.repo
    service._get_valid_access_token = deps.token

    result = await service.reconcile_history("user-1", team_id="team-9")

    assert result == {"stale_swept": 1, "checked": 6, "promoted": 3}
    assert deps.repo.fail_calls == [
        {
            "older_than_seconds": STALE_UPLOADING_SECONDS,
            "user_id": "user-1",
            "team_id": "team-9",
        }
    ]
    assert deps.repo.sync_calls == [
        {"limit": 50, "user_id": "user-1", "team_id": "team-9"}
    ]
    assert deps.token_calls == ["acct-1"]
    assert deps.provider.calls == [
        (
            "mock-access-token",
            [
                "vid-uploaded-scheduled",
                "vid-uploaded-immediate",
                "vid-processing",
                "vid-due-public",
                "vid-due-private",
                "vid-failed",
            ],
        )
    ]
    assert deps.repo.deletes == []
    updates = {item_id: kwargs for item_id, kwargs in deps.repo.updates}
    assert updates["uploaded-scheduled"]["status"] == "scheduled"
    assert updates["uploaded-immediate"]["status"] == "published"
    assert updates["uploaded-immediate"]["published_at"] is not None
    assert updates["due-public"]["status"] == "published"
    assert updates["failed"]["status"] == "failed"
    assert "processing" not in updates
    assert "due-private" not in updates


@pytest.mark.asyncio
async def test_reconcile_history_does_not_call_google_when_no_active_items():
    deps = FakeServiceDeps([], {})
    service = YouTubePublisherService(db=object(), provider=deps.provider)
    service.repo = deps.repo
    service._get_valid_access_token = deps.token

    result = await service.reconcile_history("user-1")

    assert result == {"stale_swept": 1, "checked": 0, "promoted": 0}
    assert deps.token_calls == []
    assert deps.provider.calls == []
    assert deps.repo.deletes == []


@pytest.mark.asyncio
async def test_status_group_distinguishes_all_publication_states():
    recorded = {}

    class RepoRecorder:
        async def list_items(self, _db, user_id, **kwargs):
            recorded["user_id"] = user_id
            recorded["kwargs"] = kwargs
            return []

    service = YouTubePublisherService(db=object(), provider=FakeProvider({}))
    service.repo = RepoRecorder()

    await service.list_items("user-1", status_group="history")
    assert recorded["kwargs"]["statuses"] == ["published", "cancelled"]

    await service.list_items("user-1", status_group="scheduled")
    assert recorded["kwargs"]["statuses"] == ["scheduled"]

    await service.list_items("user-1", status_group="queue")
    assert "uploaded" in recorded["kwargs"]["statuses"]
    assert "processing" in recorded["kwargs"]["statuses"]
    assert "publishing" in recorded["kwargs"]["statuses"]

    await service.list_items("user-1", status_group="failed")
    assert "failed" in recorded["kwargs"]["statuses"]

    # Unfiltered listing retains every status, including future scheduled items.
    await service.list_items("user-1")
    assert recorded["kwargs"]["statuses"] is None


@pytest.mark.asyncio
async def test_reconcile_items_route_scopes_to_authenticated_user(monkeypatch):
    from src.api.routes import youtube_publishing as routes

    calls = []

    class AuthStub:
        user_id = "user-1"
        team_id = "team-9"

    class ServiceStub:
        async def reconcile_history(self, user_id, *, team_id=None):
            calls.append((user_id, team_id))
            return {"stale_swept": 0, "checked": 2, "promoted": 1}

    async def fake_auth(_request, _db):
        return AuthStub()

    monkeypatch.setattr(routes, "_auth", fake_auth)
    monkeypatch.setattr(routes, "_service", lambda _request, _db: ServiceStub())

    response = await routes.reconcile_items(object(), object())
    assert response == {
        "reconciliation": {"stale_swept": 0, "checked": 2, "promoted": 1}
    }
    assert calls == [("user-1", "team-9")]


@pytest.mark.asyncio
async def test_repository_status_sync_scope_and_future_scheduled_exclusion():
    from src.repositories.youtube_publisher_repository import YouTubePublisherRepository

    class FakeResult:
        def __init__(self, rows):
            self.rows = rows

        def fetchall(self):
            return self.rows

    class FakeDbForSql:
        def __init__(self):
            self.statements = []
            self.commits = 0

        async def execute(self, stmt, params=None):
            sql = str(stmt)
            self.statements.append((sql, params))
            rows = [SimpleNamespace(id="stale-1")] if "UPDATE youtube_publication_items" in sql else []
            return FakeResult(rows)

        async def commit(self):
            self.commits += 1

    db = FakeDbForSql()
    await YouTubePublisherRepository.list_items_for_status_sync(
        db, limit=50, user_id="user-1", team_id="team-9"
    )
    sql, params = db.statements[0]
    assert "i.team_id = :team_id" in sql
    assert "i.youtube_video_id IS NOT NULL" in sql
    assert "i.status IN ('uploaded', 'processing')" in sql
    assert "i.status = 'scheduled' AND i.scheduled_at IS NOT NULL AND i.scheduled_at <= NOW()" in sql
    assert "DELETE" not in sql.upper()
    assert params == {"limit": 50, "user_id": "user-1", "team_id": "team-9"}

    db2 = FakeDbForSql()
    await YouTubePublisherRepository.fail_stale_uploading_items(
        db2, older_than_seconds=STALE_UPLOADING_SECONDS, user_id="user-1", team_id=None
    )
    sql2, params2 = db2.statements[0]
    assert "SET status = 'needs_attention'" in sql2
    assert "user_id = :user_id AND team_id IS NULL" in sql2
    assert params2 == {
        "seconds": STALE_UPLOADING_SECONDS,
        "user_id": "user-1",
        "team_id": None,
    }
    assert db2.commits == 1

    # Global cron sweep remains unscoped.
    db3 = FakeDbForSql()
    await YouTubePublisherRepository.list_items_for_status_sync(db3, limit=100)
    sql3, params3 = db3.statements[0]
    assert "user_id = :user_id" not in sql3
    assert params3 == {"limit": 100}
