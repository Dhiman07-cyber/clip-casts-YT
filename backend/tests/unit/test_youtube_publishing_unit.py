from datetime import datetime, timedelta, timezone
from urllib.parse import parse_qs, urlparse
import json

import pytest

from src.config import Config
from src.services.youtube_batch_scheduler import (
    ChannelScheduleConfig,
    compute_schedule_slots,
    parse_schedule_datetime,
)
from src.social.base import SocialProviderError
from src.social.token_crypto import (
    TokenEncryptionConfigError,
    decrypt_youtube_token,
    encrypt_youtube_token,
)
from src.social.youtube import (
    YouTubeProvider,
    build_srt_from_transcript,
    validate_bcp47_language,
    validate_youtube_metadata,
)


class FakeResp:
    def __init__(self, status_code=200, payload=None, headers=None, text=""):
        self.status_code = status_code
        self._payload = payload
        self.headers = headers or {}
        self.text = text or (json.dumps(payload) if payload is not None else "")

    def json(self):
        if self._payload is None:
            raise ValueError("no json")
        return self._payload


class FakeHttp:
    def __init__(self, routes):
        self.routes = routes
        self.calls = []

    def _dispatch(self, method, url, **kwargs):
        self.calls.append((method, url, kwargs))
        for (m, fragment), resp in self.routes.items():
            if m == method and fragment in url:
                if isinstance(resp, list):
                    return resp.pop(0)
                return resp
        raise AssertionError(f"Unexpected HTTP {method} {url}")

    def get(self, url, **kwargs):
        return self._dispatch("GET", url, **kwargs)

    def post(self, url, **kwargs):
        return self._dispatch("POST", url, **kwargs)

    def put(self, url, **kwargs):
        return self._dispatch("PUT", url, **kwargs)


def _cfg(**overrides) -> Config:
    c = Config()
    c.youtube_google_client_id = "yt-client-id"
    c.youtube_google_client_secret = "yt-client-secret"
    c.youtube_oauth_client_id = "yt-client-id"
    c.youtube_oauth_client_secret = "yt-client-secret"
    c.youtube_oauth_redirect_uri = "http://localhost:8000/api/integrations/youtube/oauth/callback"
    c.youtube_token_encryption_key = "dedicated-yt-token-encryption-key-32bytes"
    c.youtube_default_region = "IN"
    for k, v in overrides.items():
        setattr(c, k, v)
    return c


# ----------------------------------------------------------------------
# Token encryption (AES-256-GCM)
# ----------------------------------------------------------------------
def test_youtube_token_encryption_roundtrip_and_isolation(monkeypatch):
    cfg = _cfg()
    enc = encrypt_youtube_token("1//0g_refresh_secret_value", cfg)
    assert enc.startswith("ytv1:")
    assert "refresh_secret_value" not in enc
    assert decrypt_youtube_token(enc, cfg) == "1//0g_refresh_secret_value"

    # Wrong key fails GCM authentication tag verification
    wrong_cfg = _cfg(youtube_token_encryption_key="different-dedicated-encryption-key")
    with pytest.raises(Exception):
        decrypt_youtube_token(enc, wrong_cfg)

    # Reusing client secret as token encryption key is rejected
    monkeypatch.setenv("YOUTUBE_GOOGLE_CLIENT_SECRET", "reused-client-secret-12345")
    bad_cfg = _cfg(youtube_token_encryption_key="reused-client-secret-12345")
    with pytest.raises(TokenEncryptionConfigError):
        encrypt_youtube_token("secret", bad_cfg)


def test_youtube_token_encryption_requires_strong_key(monkeypatch):
    monkeypatch.delenv("YOUTUBE_TOKEN_ENCRYPTION_KEY", raising=False)
    with pytest.raises(TokenEncryptionConfigError):
        encrypt_youtube_token("secret", _cfg(youtube_token_encryption_key="short"))
    with pytest.raises(TokenEncryptionConfigError):
        encrypt_youtube_token("secret", _cfg(youtube_token_encryption_key=None))


# ----------------------------------------------------------------------
# Batch scheduler: Daily Window, Continuous, Timezones, DST
# ----------------------------------------------------------------------
def test_daily_window_schedule_example_matches_8am_to_10pm_ist():
    now = datetime(2026, 12, 13, 0, 0, tzinfo=timezone.utc)
    start = parse_schedule_datetime("2026-12-14T08:00", "Asia/Kolkata")
    slots = compute_schedule_slots(
        10,
        ChannelScheduleConfig(
            timezone="Asia/Kolkata",
            scheduling_mode="daily_window",
            start_at=start,
            interval_minutes=120,
            window_start="08:00",
            window_end="22:00",
        ),
        now=now,
    )
    assert len(slots) == 10
    local_strs = [local_dt.strftime("%Y-%m-%d %H:%M") for _, local_dt in slots]
    assert local_strs[:8] == [
        "2026-12-14 08:00",
        "2026-12-14 10:00",
        "2026-12-14 12:00",
        "2026-12-14 14:00",
        "2026-12-14 16:00",
        "2026-12-14 18:00",
        "2026-12-14 20:00",
        "2026-12-14 22:00",
    ]
    assert local_strs[8:] == [
        "2026-12-15 08:00",
        "2026-12-15 10:00",
    ]
    # Stored UTC timestamps are 5h30m behind IST
    assert slots[0][0].isoformat() == "2026-12-14T02:30:00+00:00"


def test_daily_window_respects_max_uploads_per_day():
    now = datetime(2026, 12, 13, 0, 0, tzinfo=timezone.utc)
    start = parse_schedule_datetime("2026-12-14T09:00", "Asia/Kolkata")
    slots = compute_schedule_slots(
        5,
        ChannelScheduleConfig(
            timezone="Asia/Kolkata",
            scheduling_mode="daily_window",
            start_at=start,
            interval_minutes=60,
            window_start="08:00",
            window_end="22:00",
            max_uploads_per_day=2,
        ),
        now=now,
    )
    local_strs = [local_dt.strftime("%Y-%m-%d %H:%M") for _, local_dt in slots]
    assert local_strs == [
        "2026-12-14 09:00",
        "2026-12-14 10:00",
        "2026-12-15 08:00",
        "2026-12-15 09:00",
        "2026-12-16 08:00",
    ]


def test_continuous_schedule_runs_overnight_and_handles_dst():
    # US Eastern spring-forward day: 2026-03-08 02:00 jumps to 03:00
    now = datetime(2026, 3, 7, 12, 0, tzinfo=timezone.utc)
    start = parse_schedule_datetime("2026-03-08T00:30", "America/New_York")
    slots = compute_schedule_slots(
        4,
        ChannelScheduleConfig(
            timezone="America/New_York",
            scheduling_mode="continuous",
            start_at=start,
            interval_minutes=120,
        ),
        now=now,
    )
    # Strictly 2 hours apart in UTC across DST transition
    for idx in range(1, len(slots)):
        assert slots[idx][0] - slots[idx - 1][0] == timedelta(hours=2)


def test_schedule_rejects_past_start_time():
    now = datetime(2026, 12, 13, 12, 0, tzinfo=timezone.utc)
    past = datetime(2026, 12, 13, 11, 0, tzinfo=timezone.utc)
    with pytest.raises(ValueError, match="past"):
        compute_schedule_slots(
            1,
            ChannelScheduleConfig(start_at=past),
            now=now,
        )


# ----------------------------------------------------------------------
# YouTube Data API v3 provider & resumable chunked upload
# ----------------------------------------------------------------------
def test_youtube_oauth_url_includes_pkce_and_select_account():
    provider = YouTubeProvider(_cfg(), session=FakeHttp({}))
    url = provider.build_authorize_url(
        state="state123",
        redirect_uri="http://localhost:8000/api/integrations/youtube/oauth/callback",
        code_challenge="challengeABC",
        select_account=True,
    )
    qs = parse_qs(urlparse(url).query)
    assert qs["code_challenge"] == ["challengeABC"]
    assert qs["code_challenge_method"] == ["S256"]
    assert qs["access_type"] == ["offline"]
    assert "select_account" in qs["prompt"][0]


def test_youtube_fetch_categories_filters_assignable_for_region():
    http = FakeHttp(
        {
            ("GET", "/videoCategories"): FakeResp(
                200,
                {
                    "items": [
                        {"id": "20", "snippet": {"title": "Gaming", "assignable": True}},
                        {"id": "24", "snippet": {"title": "Entertainment", "assignable": True}},
                        {"id": "99", "snippet": {"title": "NonAssignable", "assignable": False}},
                    ]
                },
            )
        }
    )
    provider = YouTubeProvider(_cfg(), session=http)
    cats = provider.fetch_video_categories(access_token="tok", region_code="IN")
    assert [c["id"] for c in cats] == ["24", "20"]  # sorted alphabetically
    assert http.calls[0][2]["params"]["regionCode"] == "IN"


def test_validate_youtube_metadata_enforces_publish_at_private():
    future = datetime.now(timezone.utc) + timedelta(hours=3)
    with pytest.raises(ValueError, match="private"):
        validate_youtube_metadata(
            title="Test",
            privacy_status="public",
            publish_at=future,
        )
    valid = validate_youtube_metadata(
        title="Valid Title",
        description="Desc",
        tags=["#gaming", "Gaming", "shorts"],
        category_id="20",
        privacy_status="private",
        publish_at=future,
    )
    assert valid["tags"] == ["gaming", "shorts"]
    assert valid["publish_at_iso"].endswith("Z")


def test_resumable_chunked_upload_and_session_recovery(tmp_path):
    clip_path = tmp_path / "video.mp4"
    clip_path.write_bytes(b"A" * 600_000)

    http = FakeHttp(
        {
            ("POST", "upload/youtube/v3/videos"): FakeResp(
                200, {}, headers={"Location": "https://upload.example/sess1"}
            ),
            ("PUT", "upload.example/sess1"): [
                FakeResp(308, headers={"Range": "bytes=0-262143"}),
                FakeResp(
                    200,
                    {
                        "id": "yt_vid_1",
                        "snippet": {"channelId": "UC_GAMING"},
                        "status": {
                            "privacyStatus": "private",
                            "publishAt": "2026-12-20T02:30:00Z",
                        },
                    },
                ),
            ],
        }
    )
    provider = YouTubeProvider(_cfg(), session=http)
    future = datetime(2026, 12, 20, 2, 30, tzinfo=timezone.utc)
    sess_url = provider.init_resumable_upload(
        "tok",
        file_size=600_000,
        title="Clip 1",
        category_id="20",
        privacy_status="private",
        publish_at=future,
        notify_subscribers=False,
    )
    assert sess_url == "https://upload.example/sess1"
    kind1, val1 = provider.upload_resumable_chunk(
        sess_url, "tok", str(clip_path), offset=0, total_bytes=600_000, chunk_size=262144
    )
    assert (kind1, val1) == ("incomplete", 262144)
    kind2, val2 = provider.upload_resumable_chunk(
        sess_url, "tok", str(clip_path), offset=262144, total_bytes=600_000, chunk_size=524288
    )
    assert kind2 == "complete"
    assert val2["id"] == "yt_vid_1"

    # Session recovery query
    http_recover = FakeHttp(
        {
            ("PUT", "upload.example/sess1"): FakeResp(
                308, headers={"Range": "bytes=0-524287"}
            )
        }
    )
    provider_rec = YouTubeProvider(_cfg(), session=http_recover)
    assert provider_rec.query_resumable_upload_status(sess_url, "tok", 600_000) == (
        "incomplete",
        524288,
    )


@pytest.mark.asyncio
async def test_ensure_local_user_only_inserts_for_local_fallback():
    from src.repositories.youtube_publisher_repository import YouTubePublisherRepository

    calls = []

    class FakeDb:
        async def execute(self, stmt, params=None):
            calls.append((str(stmt), params))

    db = FakeDb()
    await YouTubePublisherRepository._ensure_local_user(db, "user-123")
    assert calls == []

    await YouTubePublisherRepository._ensure_local_user(db, "local-user")
    assert len(calls) == 1
    assert "INSERT INTO users" in calls[0][0]
    assert calls[0][1] == {"id": "local-user"}


@pytest.mark.asyncio
async def test_oauth_callback_unexpected_error_redirects_with_trace_id(monkeypatch):
    from fastapi import FastAPI
    from httpx import ASGITransport, AsyncClient
    from src.api.routes import youtube_publishing as yt_routes
    from src.database import get_db

    app = FastAPI()
    app.include_router(yt_routes.router)

    async def fake_db():
        yield object()

    app.dependency_overrides[get_db] = fake_db

    class BrokenService:
        async def handle_oauth_callback(self, **_kwargs):
            raise RuntimeError("db exploded with secret_code_should_not_leak")

    monkeypatch.setattr(yt_routes, "_service", lambda *_args, **_kwargs: BrokenService())

    transport = ASGITransport(app=app, raise_app_exceptions=False)
    async with AsyncClient(transport=transport, base_url="http://testserver") as client:
        resp = await client.get(
            "/api/integrations/youtube/oauth/callback?code=secret-auth-code&state=state-123",
            follow_redirects=False,
        )

    assert resp.status_code == 302
    location = resp.headers["location"]
    assert "/publishing?" in location
    assert "oauth_error=" in location
    assert "Reference+trace+ID" in location
    assert "secret-auth-code" not in location
    assert "secret_code_should_not_leak" not in location


@pytest.mark.asyncio
async def test_unhandled_exception_preserves_trace_id():
    from httpx import ASGITransport, AsyncClient
    from src.main import create_app

    app = create_app()

    @app.get("/_test_boom")
    async def boom():
        raise RuntimeError("boom")

    transport = ASGITransport(app=app, raise_app_exceptions=False)
    async with AsyncClient(transport=transport, base_url="http://testserver") as client:
        resp = await client.get("/_test_boom", headers={"x-trace-id": "trace-abc-123"})

    assert resp.status_code == 500
    body = resp.json()
    assert body["trace_id"] == "trace-abc-123"
    assert resp.headers.get("x-trace-id") == "trace-abc-123"


def test_youtube_language_and_srt_generation_and_caption_upload():
    assert validate_bcp47_language("EN-us") == "en-us"
    with pytest.raises(ValueError, match="BCP-47"):
        validate_bcp47_language("english invalid!")

    srt = build_srt_from_transcript("Hello world this is a test clip for YouTube captions", 10.0)
    assert "00:00:00,000 -->" in srt
    assert "Hello world" in srt

    http = FakeHttp(
        {
            ("POST", "upload/youtube/v3/videos"): FakeResp(
                200, {}, headers={"Location": "https://upload.example/sess-lang"}
            ),
            ("POST", "upload/youtube/v3/captions"): FakeResp(
                200, {"id": "cap_1", "snippet": {"language": "hi", "name": "Hindi"}}
            ),
        }
    )
    provider = YouTubeProvider(_cfg(), session=http)
    provider.init_resumable_upload(
        "tok",
        file_size=1024,
        title="Hindi Gaming Short",
        category_id="20",
        language="hi",
        privacy_status="private",
    )
    video_init_body = http.calls[0][2]["json"]
    assert video_init_body["snippet"]["categoryId"] == "20"
    assert video_init_body["snippet"]["defaultLanguage"] == "hi"
    assert video_init_body["snippet"]["defaultAudioLanguage"] == "hi"

    cap_res = provider.upload_caption(
        "tok",
        video_id="vid_123",
        subtitle_content=srt,
        language="hi",
        name="Hindi",
    )
    assert cap_res["id"] == "cap_1"
    cap_call = http.calls[1]
    assert b'"videoId": "vid_123"' in cap_call[2]["data"]
    assert b'"language": "hi"' in cap_call[2]["data"]

    # 403 insufficient scope raises reauth SocialProviderError
    http_403 = FakeHttp(
        {
            ("POST", "upload/youtube/v3/captions"): FakeResp(
                403, {"error": {"message": "Insufficient Permission"}}
            )
        }
    )
    provider_403 = YouTubeProvider(_cfg(), session=http_403)
    with pytest.raises(SocialProviderError) as exc_info:
        provider_403.upload_caption("tok", video_id="vid_123", subtitle_content=srt)
    assert exc_info.value.reauth is True
