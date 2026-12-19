"""Phase 8 mocked unit tests for YouTube disclosures, CC OAuth scopes, and quota honesty."""

from datetime import datetime, timedelta, timezone
import json
from types import SimpleNamespace
from urllib.parse import parse_qs, urlparse

import pytest

from src.config import Config
from src.repositories.youtube_publisher_repository import YouTubePublisherRepository
from src.services.youtube_publisher_service import YouTubePublisherService
from src.social.base import OAuthTokens
from src.social.youtube import (
    CAPTION_SCOPE,
    YouTubeProvider,
    has_caption_scope,
    parse_scope_list,
)


class _FakeResp:
    def __init__(self, status_code=200, payload=None, headers=None):
        self.status_code = status_code
        self._payload = payload or {}
        self.headers = headers or {}
        self.text = json.dumps(self._payload)

    def json(self):
        return self._payload


class _FakeHttp:
    def __init__(self):
        self.calls = []

    def post(self, url, **kwargs):
        self.calls.append(("POST", url, kwargs))
        return _FakeResp(
            200,
            {},
            headers={"Location": "https://upload.example/resumable-session-1"},
        )


def _yt_cfg() -> Config:
    c = Config()
    c.youtube_google_client_id = "test-client-id"
    c.youtube_google_client_secret = "test-client-secret"
    c.youtube_oauth_client_id = "test-client-id"
    c.youtube_oauth_client_secret = "test-client-secret"
    c.youtube_oauth_redirect_uri = (
        "https://app.example.com/api/integrations/youtube/oauth/callback"
    )
    c.youtube_token_encryption_key = "test-encryption-key-material-32bytes!"
    return c


def test_feature_aware_caption_scope_splitting_and_detection():
    provider = YouTubeProvider(_yt_cfg(), session=_FakeHttp())

    default_url = provider.build_authorize_url(
        state="st-1",
        redirect_uri="https://app.example.com/api/integrations/youtube/oauth/callback",
    )
    default_qs = parse_qs(urlparse(default_url).query)
    default_scopes = default_qs["scope"][0].split()
    assert "https://www.googleapis.com/auth/youtube.upload" in default_scopes
    assert CAPTION_SCOPE not in default_scopes
    assert default_qs["include_granted_scopes"] == ["true"]

    caption_url = provider.build_authorize_url(
        state="st-2",
        redirect_uri="https://app.example.com/api/integrations/youtube/oauth/callback",
        select_account=False,
        include_caption_scope=True,
    )
    caption_qs = parse_qs(urlparse(caption_url).query)
    assert CAPTION_SCOPE in caption_qs["scope"][0].split()
    assert caption_qs["include_granted_scopes"] == ["true"]

    assert has_caption_scope("https://www.googleapis.com/auth/youtube.upload youtube.readonly") is False
    assert has_caption_scope(CAPTION_SCOPE) is True
    assert has_caption_scope("https://www.googleapis.com/auth/youtubepartner") is True
    assert parse_scope_list("a b  c") == ["a", "b", "c"]


def test_init_resumable_upload_preserves_unanswered_disclosures():
    http = _FakeHttp()
    provider = YouTubeProvider(_yt_cfg(), session=http)

    provider.init_resumable_upload(
        "tok",
        file_size=1024,
        title="Unanswered disclosures clip",
        privacy_status="private",
    )
    first_params = http.calls[0][2]["params"]
    first_body = http.calls[0][2]["json"]
    assert first_params["part"] == "snippet,status"
    assert "paidProductPlacementDetails" not in first_body
    assert "containsSyntheticMedia" not in first_body["status"]
    assert "selfDeclaredMadeForKids" not in first_body["status"]

    provider.init_resumable_upload(
        "tok",
        file_size=2048,
        title="Declared disclosures clip",
        privacy_status="private",
        paid_promotion=True,
        contains_synthetic_media=False,
        made_for_kids=False,
    )
    second_params = http.calls[1][2]["params"]
    second_body = http.calls[1][2]["json"]
    assert second_params["part"] == "snippet,status,paidProductPlacementDetails"
    assert second_body["paidProductPlacementDetails"] == {"hasPaidProductPlacement": True}
    assert second_body["status"]["containsSyntheticMedia"] is False
    assert second_body["status"]["selfDeclaredMadeForKids"] is False


def test_serialize_channel_separates_caption_permission_from_account_status():
    row = SimpleNamespace(
        id="acct-1",
        user_id="user-1",
        team_id=None,
        provider="youtube",
        external_account_id="UC_1",
        display_name="Main Channel",
        username="@main",
        avatar_url=None,
        account_label=None,
        token_expires_at=datetime.now(timezone.utc) + timedelta(hours=1),
        scopes="https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly",
        metadata={},
        status="active",
        last_error=None,
        created_at=datetime.now(timezone.utc),
        updated_at=datetime.now(timezone.utc),
        revoked_at=None,
        last_refreshed_at=None,
        last_verified_at=None,
        default_paid_promotion=None,
        default_contains_synthetic_media=True,
        default_made_for_kids=False,
    )
    serialized = YouTubePublisherRepository.serialize_channel(row)
    assert serialized["status"] == "active"
    assert serialized["has_caption_scope"] is False
    assert serialized["caption_status"] == "caption_permission_required"
    assert serialized["preferences"]["default_paid_promotion"] is None
    assert serialized["preferences"]["default_contains_synthetic_media"] is True
    assert serialized["preferences"]["default_made_for_kids"] is False


@pytest.mark.asyncio
async def test_caption_scope_upgrade_flow_targets_existing_channel():
    cfg = _yt_cfg()
    captured = {}

    class _RepoStub:
        @staticmethod
        async def get_channel(_db, _uid, _aid, team_id=None):
            return {
                "id": "acct-1",
                "channel_id": "UC_1",
                "channel_title": "Main Channel",
                "revoked_at": None,
                "scopes": "https://www.googleapis.com/auth/youtube.upload",
            }

        @staticmethod
        async def create_oauth_state(_db, **kwargs):
            captured["oauth_state"] = kwargs

    class _ProviderStub:
        is_configured = True

        def build_authorize_url(self, **kwargs):
            captured["authorize_kwargs"] = kwargs
            return "https://accounts.google.com/o/oauth2/v2/auth?mock=1"

        def exchange_code(self, **_kwargs):
            return OAuthTokens(
                access_token="acc",
                refresh_token=None,
                expires_at=datetime.now(timezone.utc) + timedelta(hours=1),
                scopes="https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.force-ssl",
            )

    service = YouTubePublisherService(db=object(), config=cfg, provider=_ProviderStub())
    service.repo = _RepoStub

    res = await service.start_oauth(
        "user-1",
        mode="caption_scope",
        target_account_id="acct-1",
        return_to="/publishing",
    )
    assert res["mode"] == "caption_scope"
    assert res["include_caption_scope"] is True
    assert captured["authorize_kwargs"]["include_caption_scope"] is True
    assert captured["oauth_state"]["mode"] == "caption_scope"
    assert captured["oauth_state"]["target_account_id"] == "acct-1"
