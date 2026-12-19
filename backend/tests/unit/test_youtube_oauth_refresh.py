"""Mocked OAuth refresh reliability tests for the YouTube publisher.

No test in this module contacts Google, Redis, PostgreSQL, or the network.
"""

from __future__ import annotations

import asyncio
import json
import logging
import time
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest

from src.config import Config
from src.repositories.youtube_publisher_repository import YouTubePublisherRepository
from src.services import youtube_publisher_service as yt_service_module
from src.services.youtube_publisher_service import YouTubePublisherService
from src.social import token_refresh_lock as lock_module
from src.social.base import OAuthTokens, SocialProviderError
from src.social.token_crypto import (
    YT_TOKEN_KEY_VERSION,
    decrypt_youtube_token,
    encrypt_youtube_token,
)
from src.social.token_refresh_lock import (
    YOUTUBE_REFRESH_LOCK_NAMESPACE,
    youtube_token_refresh_lock,
)
from src.social.youtube import YouTubeProvider


def _cfg(**overrides) -> Config:
    cfg = Config()
    cfg.youtube_google_client_id = "yt-client-id"
    cfg.youtube_google_client_secret = "yt-client-secret"
    cfg.youtube_oauth_client_id = "yt-client-id"
    cfg.youtube_oauth_client_secret = "yt-client-secret"
    cfg.youtube_oauth_redirect_uri = "http://localhost:8000/api/integrations/youtube/oauth/callback"
    cfg.youtube_token_encryption_key = "dedicated-yt-token-encryption-key-32bytes"
    cfg.youtube_default_region = "IN"
    for key, value in overrides.items():
        setattr(cfg, key, value)
    return cfg


class FakeResp:
    def __init__(self, status_code=200, payload=None):
        self.status_code = status_code
        self._payload = payload or {}
        self.headers = {}
        self.text = json.dumps(self._payload)

    def json(self):
        return self._payload


class FakeHttp:
    def __init__(self, routes):
        self.routes = routes
        self.calls = []

    def post(self, url, **kwargs):
        self.calls.append(("POST", url, kwargs))
        for (method, fragment), response in self.routes.items():
            if method == "POST" and fragment in url:
                return response
        raise AssertionError(f"Unexpected token endpoint request: {url}")


class FakeDb:
    def __init__(self):
        self.rollbacks = 0
        self.commits = 0

    async def rollback(self):
        self.rollbacks += 1

    async def commit(self):
        self.commits += 1


def _encrypted_channel(
    cfg: Config,
    *,
    access="stored-access-token",
    refresh="stored-refresh-token",
    expires_at: datetime | None = None,
    revoked_at: datetime | None = None,
) -> dict:
    return {
        "id": "acct-1",
        "channel_id": "UC_CHANNEL_1",
        "revoked_at": revoked_at,
        "status": "active",
        "access_token_encrypted": encrypt_youtube_token(access, cfg) if access else None,
        "refresh_token_encrypted": encrypt_youtube_token(refresh, cfg) if refresh else None,
        "token_expires_at": expires_at,
        "scopes": "https://www.googleapis.com/auth/youtube.upload",
    }


class FakeRepo:
    def __init__(
        self,
        channel: dict | None,
        *,
        update_result: bool = True,
        update_error: Exception | None = None,
        none_after_first_get: bool = False,
    ):
        self.state = dict(channel) if channel is not None else None
        self.initial = dict(channel) if channel is not None else None
        self.update_result = update_result
        self.update_error = update_error
        self.none_after_first_get = none_after_first_get
        self.get_calls = 0
        self.update_calls: list[dict] = []
        self.status_calls: list[tuple[str, str, str | None]] = []

    async def get_channel_with_tokens(self, _db, account_id: str):
        self.get_calls += 1
        if account_id != "acct-1":
            return None
        if self.none_after_first_get and self.get_calls > 1:
            return None
        # First call is the pre-lock read; later calls see persisted updates.
        return dict(self.state) if self.state is not None else None

    async def update_channel_tokens(self, _db, account_id: str, **kwargs):
        self.update_calls.append({"account_id": account_id, **kwargs})
        if self.update_error is not None:
            raise self.update_error
        if not self.update_result or self.state is None:
            return False
        self.state["access_token_encrypted"] = kwargs["access_token_encrypted"]
        if kwargs.get("refresh_token_encrypted") is not None:
            self.state["refresh_token_encrypted"] = kwargs["refresh_token_encrypted"]
        self.state["token_expires_at"] = kwargs.get("token_expires_at")
        self.state["token_key_version"] = kwargs.get("token_key_version")
        if kwargs.get("scopes") is not None:
            self.state["scopes"] = kwargs["scopes"]
        return True

    async def set_channel_status(self, _db, account_id: str, status: str, last_error):
        self.status_calls.append((account_id, status, last_error))
        if self.state is not None:
            self.state["status"] = status


class FakeProvider:
    is_configured = True

    def __init__(
        self,
        tokens: OAuthTokens | None = None,
        *,
        error: Exception | None = None,
        delay: float = 0.0,
        revoke_error: Exception | None = None,
    ):
        self.tokens = tokens
        self.error = error
        self.delay = delay
        self.revoke_error = revoke_error
        self.refresh_calls: list[str] = []
        self.revoke_calls: list[tuple[str | None, str | None]] = []

    def refresh_tokens(self, refresh_token: str) -> OAuthTokens:
        self.refresh_calls.append(refresh_token)
        if self.delay:
            time.sleep(self.delay)
        if self.error is not None:
            raise self.error
        assert self.tokens is not None
        return self.tokens

    def revoke_tokens(self, access_token=None, refresh_token=None):
        self.revoke_calls.append((access_token, refresh_token))
        if self.revoke_error is not None:
            raise self.revoke_error
        return True


def _service(cfg: Config, repo: FakeRepo, provider: FakeProvider, db=None):
    service = YouTubePublisherService(db=db or FakeDb(), config=cfg, provider=provider)
    service.repo = repo

    @asynccontextmanager
    async def fake_lock(_account_id: str):
        yield

    service._refresh_lock = fake_lock
    return service


# 1. Refresh-token decryption
def test_refresh_token_decryption_and_wrong_key_is_safe():
    cfg = _cfg()
    channel = _encrypted_channel(cfg, access="access-plain-123", refresh="refresh-plain-456")
    service = _service(cfg, FakeRepo(channel), FakeProvider())

    access, refresh = service._decrypt_channel_tokens(channel)
    assert access == "access-plain-123"
    assert refresh == "refresh-plain-456"

    wrong = _service(_cfg(youtube_token_encryption_key="wrong-encryption-key-0123456789"), FakeRepo(channel), FakeProvider())
    with pytest.raises(SocialProviderError) as excinfo:
        wrong._decrypt_channel_tokens(channel)
    message = str(excinfo.value)
    assert "could not be decrypted" in message.lower()
    assert "access-plain-123" not in message
    assert "refresh-plain-456" not in message
    assert channel["access_token_encrypted"] not in message
    assert channel["refresh_token_encrypted"] not in message


def test_decrypt_tokens_handles_malformed_ciphertext_safely():
    cfg = _cfg()
    channel = _encrypted_channel(cfg)
    channel["refresh_token_encrypted"] = "ytv1:not-valid-ciphertext"
    service = _service(cfg, FakeRepo(channel), FakeProvider())
    with pytest.raises(SocialProviderError) as excinfo:
        service._decrypt_channel_tokens(channel)
    assert "stored-refresh-token" not in str(excinfo.value)
    assert "ytv1:not-valid-ciphertext" not in str(excinfo.value)


# 2. Access-token expiry detection
def test_needs_refresh_expiry_detection():
    now = datetime(2026, 12, 15, 12, 0, tzinfo=timezone.utc)
    check = YouTubePublisherService._needs_refresh

    assert check("access", "refresh", now + timedelta(hours=1), now=now) is False
    assert check("access", "refresh", now + timedelta(minutes=4), now=now) is True
    assert check("access", "refresh", now - timedelta(minutes=1), now=now) is True
    assert check("access", "refresh", None, now=now) is True
    assert check("", "refresh", now + timedelta(hours=1), now=now) is True
    assert check("access", None, now - timedelta(hours=1), now=now) is False


def test_naive_expiry_is_treated_as_utc():
    cfg = _cfg()
    expires = (datetime.now(timezone.utc) - timedelta(minutes=30)).replace(tzinfo=None)
    channel = _encrypted_channel(cfg, expires_at=expires)
    parsed = yt_service_module._parse_dt(expires)
    assert parsed is not None and parsed.tzinfo is not None
    assert YouTubePublisherService._needs_refresh("a", "r", parsed) is True


# 3 & 4. Successful mocked refresh, updated access-token storage, scopes persistence
@pytest.mark.asyncio
async def test_successful_refresh_updates_encrypted_access_token_and_scopes(caplog):
    cfg = _cfg()
    expired = datetime.now(timezone.utc) - timedelta(hours=1)
    fresh_expiry = datetime.now(timezone.utc) + timedelta(hours=1)
    channel = _encrypted_channel(cfg, access="old-access", refresh="old-refresh", expires_at=expired)
    repo = FakeRepo(channel)
    provider = FakeProvider(
        OAuthTokens(
            access_token="new-access-secret",
            refresh_token=None,
            expires_at=fresh_expiry,
            scopes="https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.force-ssl",
        )
    )
    service = _service(cfg, repo, provider)

    caplog.set_level(logging.DEBUG)
    token = await service._get_valid_access_token(dict(channel))

    assert token == "new-access-secret"
    assert provider.refresh_calls == ["old-refresh"]
    assert len(repo.update_calls) == 1
    call = repo.update_calls[0]
    assert call["account_id"] == "acct-1"
    assert call["access_token_encrypted"].startswith("ytv1:")
    assert "new-access-secret" not in call["access_token_encrypted"]
    assert decrypt_youtube_token(call["access_token_encrypted"], cfg) == "new-access-secret"
    assert call["refresh_token_encrypted"] is None
    assert call["token_expires_at"] == fresh_expiry
    assert call["token_key_version"] == YT_TOKEN_KEY_VERSION
    assert "youtube.force-ssl" in (call["scopes"] or "")
    assert repo.state["scopes"].endswith("youtube.force-ssl")
    assert "new-access-secret" not in caplog.text
    assert "old-refresh" not in caplog.text

    # A second call using the persisted expiry returns the new token without refreshing.
    second = await service._get_valid_access_token(dict(channel))
    assert second == "new-access-secret"
    assert len(provider.refresh_calls) == 1


@pytest.mark.asyncio
async def test_updated_tokens_are_returned_when_access_still_valid():
    cfg = _cfg()
    channel = _encrypted_channel(
        cfg,
        access="still-valid-access",
        refresh="refresh",
        expires_at=datetime.now(timezone.utc) + timedelta(hours=1),
    )
    provider = FakeProvider()
    repo = FakeRepo(channel)
    service = _service(cfg, repo, provider)
    assert await service._get_valid_access_token(dict(channel)) == "still-valid-access"
    assert provider.refresh_calls == []
    assert repo.get_calls == 0
    assert repo.update_calls == []


# 5. Refresh-token retention when no replacement is returned / rotation safety
@pytest.mark.asyncio
async def test_refresh_token_retained_when_google_returns_no_replacement():
    cfg = _cfg()
    expired = datetime.now(timezone.utc) - timedelta(hours=1)
    fresh_expiry = datetime.now(timezone.utc) + timedelta(hours=1)
    channel = _encrypted_channel(cfg, access="old-access", refresh="keep-this-refresh", expires_at=expired)
    original_refresh_ciphertext = channel["refresh_token_encrypted"]
    repo = FakeRepo(channel)
    http = FakeHttp(
        {
            ("POST", "oauth2.googleapis.com/token"): FakeResp(
                200,
                {
                    "access_token": "fresh-access-from-google",
                    "expires_in": 3600,
                    "scope": "https://www.googleapis.com/auth/youtube.upload",
                    "token_type": "Bearer",
                },
            )
        }
    )
    provider = YouTubeProvider(cfg, session=http)
    service = YouTubePublisherService(db=FakeDb(), config=cfg, provider=provider)
    service.repo = repo

    @asynccontextmanager
    async def fake_lock(_account_id: str):
        yield

    service._refresh_lock = fake_lock
    token = await service._get_valid_access_token(dict(channel))

    assert token == "fresh-access-from-google"
    assert len(repo.update_calls) == 1
    assert repo.update_calls[0]["refresh_token_encrypted"] is None
    assert repo.state["refresh_token_encrypted"] == original_refresh_ciphertext
    assert decrypt_youtube_token(repo.state["refresh_token_encrypted"], cfg) == "keep-this-refresh"
    assert repo.state["token_expires_at"] >= fresh_expiry - timedelta(minutes=1)
    assert http.calls[0][2]["data"]["refresh_token"] == "keep-this-refresh"


@pytest.mark.asyncio
async def test_rotated_refresh_token_is_encrypted_and_persisted():
    cfg = _cfg()
    channel = _encrypted_channel(
        cfg,
        access="old-access",
        refresh="old-refresh-token",
        expires_at=datetime.now(timezone.utc) - timedelta(hours=1),
    )
    repo = FakeRepo(channel)
    provider = FakeProvider(
        OAuthTokens(
            access_token="rotated-access-token",
            refresh_token="new-rotated-refresh-token",
            expires_at=datetime.now(timezone.utc) + timedelta(hours=1),
            scopes="scope-rotated",
        )
    )
    service = _service(cfg, repo, provider)
    assert await service._get_valid_access_token(dict(channel)) == "rotated-access-token"
    call = repo.update_calls[0]
    assert call["refresh_token_encrypted"].startswith("ytv1:")
    assert "new-rotated-refresh-token" not in call["refresh_token_encrypted"]
    assert decrypt_youtube_token(call["refresh_token_encrypted"], cfg) == "new-rotated-refresh-token"
    assert decrypt_youtube_token(repo.state["refresh_token_encrypted"], cfg) == "new-rotated-refresh-token"
    assert repo.state["scopes"] == "scope-rotated"


# 6. Invalid-grant response
@pytest.mark.asyncio
async def test_invalid_grant_marks_channel_reauth_required_without_token_leak(caplog):
    cfg = _cfg()
    channel = _encrypted_channel(
        cfg,
        access="old-access-token",
        refresh="very-secret-refresh-token",
        expires_at=datetime.now(timezone.utc) - timedelta(hours=1),
    )
    repo = FakeRepo(channel)
    http = FakeHttp(
        {
            ("POST", "oauth2.googleapis.com/token"): FakeResp(
                400,
                {"error": "invalid_grant", "error_description": "Token has been expired or revoked."},
            )
        }
    )
    provider = YouTubeProvider(cfg, session=http)
    service = YouTubePublisherService(db=FakeDb(), config=cfg, provider=provider)
    service.repo = repo

    @asynccontextmanager
    async def fake_lock(_account_id: str):
        yield

    service._refresh_lock = fake_lock
    caplog.set_level(logging.DEBUG)
    with pytest.raises(SocialProviderError) as excinfo:
        await service._get_valid_access_token(dict(channel))

    exc = excinfo.value
    assert exc.reauth is True
    assert exc.revoked is True
    assert repo.update_calls == []
    assert len(repo.status_calls) == 1
    account_id, status, last_error = repo.status_calls[0]
    assert account_id == "acct-1"
    assert status == "reauth_required"
    assert last_error
    assert "very-secret-refresh-token" not in last_error
    assert "very-secret-refresh-token" not in str(exc)
    assert "old-access-token" not in str(exc)
    assert "very-secret-refresh-token" not in caplog.text


@pytest.mark.asyncio
async def test_retryable_refresh_error_does_not_mark_reauth_required():
    cfg = _cfg()
    channel = _encrypted_channel(
        cfg,
        expires_at=datetime.now(timezone.utc) - timedelta(hours=1),
    )
    repo = FakeRepo(channel)
    provider = FakeProvider(error=SocialProviderError("temporary outage", retryable=True))
    service = _service(cfg, repo, provider)
    with pytest.raises(SocialProviderError) as excinfo:
        await service._get_valid_access_token(dict(channel))
    assert excinfo.value.retryable is True
    assert repo.status_calls == []
    assert repo.update_calls == []


# 7. Revoked-token handling
@pytest.mark.asyncio
async def test_revoked_channel_does_not_contact_google():
    cfg = _cfg()
    channel = _encrypted_channel(
        cfg,
        expires_at=datetime.now(timezone.utc) + timedelta(hours=1),
        revoked_at=datetime.now(timezone.utc),
    )
    repo = FakeRepo(channel)
    provider = FakeProvider()
    service = _service(cfg, repo, provider)
    with pytest.raises(SocialProviderError) as excinfo:
        await service._get_valid_access_token(dict(channel))
    assert excinfo.value.reauth is True
    assert provider.refresh_calls == []
    assert repo.get_calls == 0


@pytest.mark.asyncio
async def test_channel_disconnected_mid_refresh_revokes_new_grant(caplog):
    cfg = _cfg()
    channel = _encrypted_channel(
        cfg,
        expires_at=datetime.now(timezone.utc) - timedelta(hours=1),
    )
    repo = FakeRepo(channel, update_result=False)
    provider = FakeProvider(
        OAuthTokens(
            access_token="fresh-access-to-revoke",
            refresh_token="fresh-refresh-to-revoke",
            expires_at=datetime.now(timezone.utc) + timedelta(hours=1),
        )
    )
    service = _service(cfg, repo, provider)
    caplog.set_level(logging.DEBUG)
    with pytest.raises(SocialProviderError) as excinfo:
        await service._get_valid_access_token(dict(channel))

    assert excinfo.value.reauth is True
    assert provider.revoke_calls == [("fresh-access-to-revoke", "fresh-refresh-to-revoke")]
    assert "fresh-access-to-revoke" not in str(excinfo.value)
    assert "fresh-refresh-to-revoke" not in str(excinfo.value)
    assert "fresh-access-to-revoke" not in caplog.text
    assert "fresh-refresh-to-revoke" not in caplog.text


@pytest.mark.asyncio
async def test_channel_disconnected_mid_refresh_without_rotation_revokes_existing_refresh():
    cfg = _cfg()
    channel = _encrypted_channel(
        cfg,
        expires_at=datetime.now(timezone.utc) - timedelta(hours=1),
    )
    repo = FakeRepo(channel, update_result=False)
    provider = FakeProvider(
        OAuthTokens(
            access_token="fresh-access-only",
            refresh_token=None,
            expires_at=datetime.now(timezone.utc) + timedelta(hours=1),
        )
    )
    service = _service(cfg, repo, provider)
    with pytest.raises(SocialProviderError):
        await service._get_valid_access_token(dict(channel))
    assert provider.revoke_calls == [("fresh-access-only", "stored-refresh-token")]


@pytest.mark.asyncio
async def test_revoke_failure_is_best_effort_and_does_not_leak_tokens(caplog):
    cfg = _cfg()
    channel = _encrypted_channel(
        cfg,
        expires_at=datetime.now(timezone.utc) - timedelta(hours=1),
    )
    repo = FakeRepo(channel, update_result=False)
    provider = FakeProvider(
        OAuthTokens(
            access_token="fresh-access-secret",
            refresh_token="fresh-refresh-secret",
            expires_at=datetime.now(timezone.utc) + timedelta(hours=1),
        ),
        revoke_error=RuntimeError("revoke endpoint failed with fresh-refresh-secret"),
    )
    service = _service(cfg, repo, provider)
    caplog.set_level(logging.DEBUG)
    with pytest.raises(SocialProviderError) as excinfo:
        await service._get_valid_access_token(dict(channel))
    assert excinfo.value.reauth is True
    assert "fresh-access-secret" not in caplog.text
    assert "fresh-refresh-secret" not in caplog.text
    assert "fresh-refresh-secret" not in str(excinfo.value)


@pytest.mark.asyncio
async def test_channel_disappeared_mid_refresh_raises_reauth():
    cfg = _cfg()
    channel = _encrypted_channel(
        cfg,
        expires_at=datetime.now(timezone.utc) - timedelta(hours=1),
    )
    repo = FakeRepo(None)
    provider = FakeProvider()
    service = _service(cfg, repo, provider)
    with pytest.raises(SocialProviderError) as excinfo:
        await service._get_valid_access_token(dict(channel))
    assert excinfo.value.reauth is True
    assert repo.get_calls == 1
    assert provider.refresh_calls == []
    assert repo.update_calls == []


# 8. Simultaneous refresh protection
@pytest.mark.asyncio
async def test_simultaneous_refreshes_share_lock_and_only_call_google_once():
    cfg = _cfg()
    expired = datetime.now(timezone.utc) - timedelta(hours=1)
    fresh_expiry = datetime.now(timezone.utc) + timedelta(hours=1)
    channel = _encrypted_channel(cfg, access="old-access", refresh="old-refresh", expires_at=expired)
    repo = FakeRepo(channel)
    provider = FakeProvider(
        OAuthTokens(
            access_token="refreshed-access",
            refresh_token=None,
            expires_at=fresh_expiry,
            scopes="scope-once",
        ),
        delay=0.05,
    )
    service = YouTubePublisherService(db=FakeDb(), config=cfg, provider=provider)
    service.repo = repo
    locks: dict[str, asyncio.Lock] = {}

    @asynccontextmanager
    async def serialized_lock(account_id: str):
        lock = locks.setdefault(account_id, asyncio.Lock())
        async with lock:
            yield

    service._refresh_lock = serialized_lock
    first_channel = dict(channel)
    second_channel = dict(channel)

    results = await asyncio.gather(
        service._get_valid_access_token(first_channel),
        service._get_valid_access_token(second_channel),
    )

    assert results == ["refreshed-access", "refreshed-access"]
    assert provider.refresh_calls == ["old-refresh"]
    assert len(repo.update_calls) == 1
    # Both requests re-read inside the lock. The second sees the fresh token
    # persisted by the first and skips Google entirely.
    assert repo.get_calls == 2
    assert decrypt_youtube_token(repo.state["access_token_encrypted"], cfg) == "refreshed-access"
    assert decrypt_youtube_token(repo.state["refresh_token_encrypted"], cfg) == "old-refresh"
    assert repo.state["scopes"] == "scope-once"


@pytest.mark.asyncio
async def test_refresh_advisory_lock_uses_dedicated_connection(monkeypatch):
    statements = []
    commits = []

    class FakeConnection:
        async def execute(self, stmt, params=None):
            statements.append((str(stmt), params))

        async def commit(self):
            commits.append(True)

    @asynccontextmanager
    async def fake_session_lock_connection(_db):
        yield FakeConnection()

    monkeypatch.setattr(lock_module, "session_lock_connection", fake_session_lock_connection)
    async with youtube_token_refresh_lock(object(), "acct-1"):
        pass

    assert len(statements) == 1
    sql, params = statements[0]
    assert "pg_advisory_lock" in sql
    assert params == {
        "key": "youtube-oauth-refresh:acct-1",
        "namespace": YOUTUBE_REFRESH_LOCK_NAMESPACE,
    }
    assert commits == [True]


# 9. Encryption failure
@pytest.mark.asyncio
async def test_encryption_failure_is_wrapped_safely_and_nothing_is_persisted(
    monkeypatch, caplog
):
    cfg = _cfg()
    channel = _encrypted_channel(
        cfg,
        expires_at=datetime.now(timezone.utc) - timedelta(hours=1),
    )
    repo = FakeRepo(channel)
    provider = FakeProvider(
        OAuthTokens(
            access_token="new-access-secret-value",
            refresh_token=None,
            expires_at=datetime.now(timezone.utc) + timedelta(hours=1),
        )
    )
    service = _service(cfg, repo, provider)

    def broken_encrypt(*_args, **_kwargs):
        raise RuntimeError("encryption exploded with new-access-secret-value")

    monkeypatch.setattr(yt_service_module, "encrypt_youtube_token", broken_encrypt)
    caplog.set_level(logging.DEBUG)
    with pytest.raises(SocialProviderError) as excinfo:
        await service._get_valid_access_token(dict(channel))

    message = str(excinfo.value)
    assert "encrypted" in message.lower()
    assert "new-access-secret-value" not in message
    assert "encryption exploded" not in message
    assert "new-access-secret-value" not in caplog.text
    assert repo.update_calls == []


# 10. Database persistence failure
@pytest.mark.asyncio
async def test_database_persistence_failure_rolls_back_and_is_safe(caplog):
    cfg = _cfg()
    channel = _encrypted_channel(
        cfg,
        expires_at=datetime.now(timezone.utc) - timedelta(hours=1),
    )
    repo = FakeRepo(channel, update_error=RuntimeError("database dropped new-access-secret"))
    provider = FakeProvider(
        OAuthTokens(
            access_token="new-access-secret",
            refresh_token="new-refresh-secret",
            expires_at=datetime.now(timezone.utc) + timedelta(hours=1),
        )
    )
    db = FakeDb()
    service = _service(cfg, repo, provider, db=db)
    caplog.set_level(logging.DEBUG)
    with pytest.raises(SocialProviderError) as excinfo:
        await service._get_valid_access_token(dict(channel))

    assert db.rollbacks == 1
    message = str(excinfo.value)
    assert "save refreshed" in message.lower()
    assert "new-access-secret" not in message
    assert "new-refresh-secret" not in message
    assert "database dropped" not in message
    assert "new-access-secret" not in caplog.text
    assert "new-refresh-secret" not in caplog.text


# Repository SQL contracts for token persistence and reauth flagging
@pytest.mark.asyncio
async def test_repository_update_tokens_uses_coalesce_for_refresh_and_scopes():
    statements = []

    class FakeResult:
        def fetchone(self):
            return SimpleNamespace(id="acct-1")

    class FakeDbForSql:
        async def execute(self, stmt, params=None):
            statements.append((str(stmt), params))
            return FakeResult()

        async def commit(self):
            return None

    stored = await YouTubePublisherRepository.update_channel_tokens(
        FakeDbForSql(),
        "acct-1",
        access_token_encrypted="enc-new-access",
        refresh_token_encrypted=None,
        token_expires_at=datetime.now(timezone.utc) + timedelta(hours=1),
        token_key_version=YT_TOKEN_KEY_VERSION,
        scopes="scope-a",
    )
    assert stored is True
    sql, params = statements[0]
    assert "COALESCE(" in sql and "refresh_token_encrypted" in sql
    assert "scopes = COALESCE(:scopes, scopes)" in sql
    assert params["refresh_token_encrypted"] is None
    assert params["scopes"] == "scope-a"


@pytest.mark.asyncio
async def test_repository_set_channel_status_reauth_marks_pending_items_expired():
    statements = []

    class FakeDbForSql:
        async def execute(self, stmt, params=None):
            statements.append((str(stmt), params))
            return SimpleNamespace()

        async def commit(self):
            return None

    await YouTubePublisherRepository.set_channel_status(
        FakeDbForSql(), "acct-1", "reauth_required", "Reconnect this channel."
    )
    assert len(statements) == 2
    assert "status = :status" in statements[0][0]
    assert "status = 'connection_expired'" in statements[1][0]
    assert "status IN ('queued', 'paused')" in statements[1][0]
    assert statements[1][1] == {"id": "acct-1", "last_error": "Reconnect this channel."}
