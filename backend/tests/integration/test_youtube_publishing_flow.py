from datetime import datetime, timedelta, timezone
import hashlib
import hmac
import time
from urllib.parse import parse_qs, urlparse
from uuid import uuid4

import pytest
from sqlalchemy import text

from src.api.routes import youtube_publishing as yt_routes
from src.services.youtube_publisher_service import YouTubePublisherService
from src.social.base import OAuthTokens, SocialProviderError
from src.social.token_crypto import decrypt_youtube_token
from tests.conftest import FakeQueueAdapter
from tests.fixtures.factories import create_clip, create_source, create_task, create_user


class MockYouTubeProvider:
    name = "youtube"
    display_name = "YouTube"
    is_configured = True
    uses_pkce = True

    def __init__(self):
        self.channels_by_code = {
            "code-gaming": [
                {
                    "channel_id": "UC_GAMING",
                    "title": "Gaming Channel",
                    "custom_url": "@gaming",
                    "thumbnail_url": "https://example.com/g.jpg",
                }
            ],
            "code-ent": [
                {
                    "channel_id": "UC_ENT",
                    "title": "Entertainment Channel",
                    "custom_url": "@ent",
                    "thumbnail_url": "https://example.com/e.jpg",
                }
            ],
            "code-vlogs": [
                {
                    "channel_id": "UC_VLOGS",
                    "title": "People & Vlogs Channel",
                    "custom_url": "@vlogs",
                    "thumbnail_url": "https://example.com/v.jpg",
                }
            ],
            "code-comedy": [
                {
                    "channel_id": "UC_COMEDY",
                    "title": "Comedy Channel",
                    "custom_url": "@comedy",
                    "thumbnail_url": "https://example.com/c.jpg",
                }
            ],
            "code-edu": [
                {
                    "channel_id": "UC_EDU",
                    "title": "Education Channel",
                    "custom_url": "@edu",
                    "thumbnail_url": "https://example.com/ed.jpg",
                }
            ],
            "code-multi": [
                {
                    "channel_id": "UC_BRAND_1",
                    "title": "Brand One",
                    "custom_url": "@brand1",
                    "thumbnail_url": None,
                },
                {
                    "channel_id": "UC_BRAND_2",
                    "title": "Brand Two",
                    "custom_url": "@brand2",
                    "thumbnail_url": None,
                },
            ],
        }
        self.active_token_channels = {}
        self.uploads = []
        self.upload_counter = 0
        self.refresh_error = None
        self.upload_error = None
        self.force_returned_channel_id = None
        self.force_processing = False
        self.resumable_status = ("expired", 0)
        self.video_statuses = {}
        self.revoked_tokens = []

    def build_authorize_url(self, *, state, redirect_uri, code_challenge=None, select_account=True):
        return (
            f"https://accounts.google.com/o/oauth2/v2/auth?state={state}"
            f"&redirect_uri={redirect_uri}&code_challenge={code_challenge or ''}"
        )

    def exchange_code(self, *, code, redirect_uri, code_verifier=None):
        access = f"acc:{code}"
        refresh = None if code == "code-no-refresh" else f"ref:{code}"
        if code == "code-no-refresh":
            self.active_token_channels[access] = self.channels_by_code["code-gaming"]
        elif code in self.channels_by_code:
            self.active_token_channels[access] = self.channels_by_code[code]
        else:
            raise SocialProviderError("Invalid code")
        return OAuthTokens(
            access_token=access,
            refresh_token=refresh,
            expires_at=datetime.now(timezone.utc) + timedelta(hours=1),
            scopes="https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly",
        )

    def refresh_tokens(self, refresh_token):
        if self.refresh_error:
            raise self.refresh_error
        code = refresh_token.split(":", 1)[1]
        access = f"acc-refreshed:{code}"
        self.active_token_channels[access] = self.channels_by_code.get(
            code, self.channels_by_code["code-gaming"]
        )
        return OAuthTokens(
            access_token=access,
            refresh_token=None,  # Google omits refresh_token on refresh
            expires_at=datetime.now(timezone.utc) + timedelta(hours=1),
        )

    def fetch_channels(self, access_token):
        if access_token in self.active_token_channels:
            return self.active_token_channels[access_token]
        if access_token.startswith("acc:"):
            code = access_token.split(":", 1)[1]
            if code in self.channels_by_code:
                return self.channels_by_code[code]
        return self.channels_by_code["code-gaming"]

    def fetch_video_categories(self, *, access_token=None, api_key=None, region_code="IN"):
        return [
            {"id": "23", "title": "Comedy", "assignable": True, "region_code": region_code},
            {"id": "24", "title": "Entertainment", "assignable": True, "region_code": region_code},
            {"id": "20", "title": "Gaming", "assignable": True, "region_code": region_code},
            {"id": "22", "title": "People & Blogs", "assignable": True, "region_code": region_code},
        ]

    def init_resumable_upload(self, access_token, **kwargs):
        if self.upload_error:
            raise self.upload_error
        self.upload_counter += 1
        session_url = f"https://upload.youtube.test/session/{self.upload_counter}"
        self._pending_init = {**kwargs, "access_token": access_token, "session_url": session_url}
        return session_url

    def query_resumable_upload_status(self, session_url, access_token, total_bytes):
        return self.resumable_status

    def upload_resumable_chunk(self, session_url, access_token, file_path, *, offset, total_bytes, chunk_size=0):
        if self.upload_error:
            raise self.upload_error
        init = getattr(self, "_pending_init", {})
        channels = self.fetch_channels(access_token)
        actual_channel = self.force_returned_channel_id or channels[0]["channel_id"]
        vid = f"yt_vid_{self.upload_counter}"
        publish_at = init.get("publish_at")
        payload = {
            "id": vid,
            "snippet": {"channelId": actual_channel, "title": init.get("title")},
            "status": {
                "privacyStatus": init.get("privacy_status", "private"),
                "publishAt": publish_at.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
                if publish_at
                else None,
                "uploadStatus": "uploaded",
            },
            "processingDetails": {
                "processingStatus": "processing" if self.force_processing else "succeeded"
            },
        }
        self.uploads.append({"session_url": session_url, "init": init, "payload": payload})
        self.video_statuses[vid] = payload
        return ("complete", payload)

    def fetch_videos_status(self, access_token, video_ids):
        return {vid: self.video_statuses[vid] for vid in video_ids if vid in self.video_statuses}

    def revoke_tokens(self, access_token, refresh_token):
        self.revoked_tokens.append((access_token, refresh_token))
        return True


def _headers_for(user_id: str) -> dict[str, str]:
    ts = str(int(time.time()))
    sig = hmac.new(
        b"test-backend-auth-secret", f"{user_id}:{ts}".encode("utf-8"), hashlib.sha256
    ).hexdigest()
    return {
        "x-clipscast-user-id": user_id,
        "x-clipscast-ts": ts,
        "x-clipscast-signature": sig,
    }


@pytest.fixture
async def yt_setup(app, client, db_session, auth_headers, monkeypatch, tmp_path):
    FakeQueueAdapter.enqueued_jobs.clear()
    db_name = (await db_session.execute(text("SELECT current_database()"))).scalar_one()
    if db_name != "clipscast":
        await db_session.execute(
            text(
                """
                TRUNCATE TABLE
                    youtube_upload_attempts,
                    youtube_publication_items,
                    youtube_publication_batches,
                    youtube_category_cache,
                    youtube_channel_preferences,
                    youtube_oauth_pending_selections,
                    youtube_quota_daily,
                    social_oauth_states,
                    social_accounts,
                    generated_clips,
                    tasks,
                    sources
                CASCADE
                """
            )
        )
        await db_session.commit()

    cfg = app.state.config
    cfg.youtube_google_client_id = "test-google-client-id"
    cfg.youtube_google_client_secret = "test-google-client-secret"
    cfg.youtube_oauth_client_id = "test-google-client-id"
    cfg.youtube_oauth_client_secret = "test-google-client-secret"
    cfg.youtube_oauth_redirect_uri = "http://localhost:8000/api/integrations/youtube/oauth/callback"
    cfg.youtube_token_encryption_key = "test-dedicated-yt-token-encryption-key-2026"
    cfg.youtube_default_region = "IN"
    cfg.youtube_upload_daily_quota = 100

    mock_provider = MockYouTubeProvider()
    monkeypatch.setattr(
        yt_routes,
        "_service",
        lambda request, db: YouTubePublisherService(
            db, cfg, queue_adapter=FakeQueueAdapter, provider=mock_provider
        ),
    )

    await create_user(db_session, user_id="user-1", email="creator1@example.com")
    await create_user(db_session, user_id="user-2", email="creator2@example.com")
    source = await create_source(db_session, title="Long Podcast Episode")
    task = await create_task(db_session, user_id="user-1", source_id=source["id"])

    clips = []
    for idx in range(1, 5):
        media = tmp_path / f"clip_{idx}.mp4"
        media.write_bytes(b"MP4DATA" * 1024)
        clip_id = str(uuid4())
        await db_session.execute(
            text(
                """
                INSERT INTO generated_clips (
                    id, task_id, filename, file_path, start_time, end_time, duration,
                    text, relevance_score, reasoning, clip_order, hook_title, created_at, updated_at
                ) VALUES (
                    :id, :task_id, :fn, :fp, '00:00', '00:15', 15,
                    :txt, 0.95, 'Seeded clip', :ord, :ht, NOW(), NOW()
                )
                """
            ),
            {
                "id": clip_id,
                "task_id": task["id"],
                "fn": f"clip_{idx}.mp4",
                "fp": str(media),
                "txt": f"Transcript for clip {idx}",
                "ord": idx,
                "ht": f"Viral Moment {idx}",
            },
        )
        clips.append({"id": clip_id})
    await db_session.execute(
        text("UPDATE tasks SET generated_clips_ids = :ids WHERE id = :tid"),
        {"ids": [c["id"] for c in clips], "tid": task["id"]},
    )
    await db_session.commit()

    try:
        yield mock_provider, cfg, task, clips
    finally:
        if db_name != "clipscast":
            await db_session.rollback()
            await db_session.execute(
                text(
                    """
                    TRUNCATE TABLE
                        youtube_upload_attempts,
                        youtube_publication_items,
                        youtube_publication_batches,
                        youtube_category_cache,
                        youtube_channel_preferences,
                        youtube_oauth_pending_selections,
                        youtube_quota_daily,
                        social_oauth_states,
                        social_accounts,
                        generated_clips,
                        tasks,
                        sources
                    CASCADE
                    """
                )
            )
            await db_session.commit()


async def _connect_channel(client, headers, code: str):
    start = await client.post("/api/integrations/youtube/oauth/start", headers=headers, json={})
    assert start.status_code == 200
    state = start.json()["state"]
    cb = await client.get(
        "/api/integrations/youtube/oauth/callback",
        params={"code": code, "state": state},
        follow_redirects=False,
    )
    assert cb.status_code == 302
    return cb.headers["location"], state


@pytest.mark.asyncio
async def test_oauth_multi_channel_encryption_replay_and_isolation(
    yt_setup, client, db_session, auth_headers
):
    provider, cfg, _task, _clips = yt_setup

    # 1. Connect 5 independent channels (no 3/4 channel cap)
    for code in ("code-gaming", "code-ent", "code-vlogs", "code-comedy", "code-edu"):
        loc, state = await _connect_channel(client, auth_headers, code)
        assert "connected=youtube" in loc
        # Replay of consumed state fails cleanly
        replay = await client.get(
            "/api/integrations/youtube/oauth/callback",
            params={"code": code, "state": state},
            follow_redirects=False,
        )
        assert "oauth_error=" in replay.headers["location"]

    # 2. Denial handling
    denial = await client.get(
        "/api/integrations/youtube/oauth/callback",
        params={"error": "access_denied", "state": "unused"},
        follow_redirects=False,
    )
    assert "oauth_error=access_denied" in denial.headers["location"]

    # 3. Verify 5 independent connections and encrypted tokens never leaked to API
    ch_res = await client.get("/api/integrations/youtube/channels", headers=auth_headers)
    assert ch_res.status_code == 200
    channels = ch_res.json()["channels"]
    assert len(channels) == 5
    for ch in channels:
        assert "access_token_encrypted" not in ch
        assert "refresh_token_encrypted" not in ch

    # Verify DB stores AES-256-GCM encrypted refresh token
    raw_row = (
        await db_session.execute(
            text(
                "SELECT access_token_encrypted, refresh_token_encrypted, token_key_version "
                "FROM social_accounts WHERE id = :id"
            ),
            {"id": channels[0]["id"]},
        )
    ).fetchone()
    assert raw_row.token_key_version == "yt_gcm_v1"
    assert raw_row.refresh_token_encrypted.startswith("ytv1:")
    assert decrypt_youtube_token(raw_row.refresh_token_encrypted, cfg) == "ref:code-gaming"

    # 4. Reconnect with mismatched channel is rejected without overwriting original credentials
    gaming = next(c for c in channels if c["channel_id"] == "UC_GAMING")
    recon_start = await client.post(
        "/api/integrations/youtube/oauth/start",
        headers=auth_headers,
        json={"mode": "reconnect", "target_account_id": gaming["id"]},
    )
    recon_cb = await client.get(
        "/api/integrations/youtube/oauth/callback",
        params={"code": "code-ent", "state": recon_start.json()["state"]},
        follow_redirects=False,
    )
    assert "oauth_error=" in recon_cb.headers["location"]

    # Reconnect matching channel without new refresh token preserves existing refresh token
    recon_ok_start = await client.post(
        "/api/integrations/youtube/oauth/start",
        headers=auth_headers,
        json={"mode": "reconnect", "target_account_id": gaming["id"]},
    )
    recon_ok_cb = await client.get(
        "/api/integrations/youtube/oauth/callback",
        params={"code": "code-no-refresh", "state": recon_ok_start.json()["state"]},
        follow_redirects=False,
    )
    assert "connected=youtube" in recon_ok_cb.headers["location"]
    raw_after = (
        await db_session.execute(
            text("SELECT refresh_token_encrypted FROM social_accounts WHERE id = :id"),
            {"id": gaming["id"]},
        )
    ).fetchone()
    assert decrypt_youtube_token(raw_after.refresh_token_encrypted, cfg) == "ref:code-gaming"

    # 5. Multi-channel OAuth pending selection flow
    multi_loc, _ = await _connect_channel(client, auth_headers, "code-multi")
    sel_id = parse_qs(urlparse(multi_loc).query)["select_channel"][0]
    bad_sel = await client.post(
        f"/api/integrations/youtube/oauth/pending/{sel_id}/select",
        headers=auth_headers,
        json={"channel_ids": ["UC_FAKE_INJECTED"]},
    )
    assert bad_sel.status_code == 400
    good_sel = await client.post(
        f"/api/integrations/youtube/oauth/pending/{sel_id}/select",
        headers=auth_headers,
        json={"channel_ids": ["UC_BRAND_1", "UC_BRAND_2"]},
    )
    assert good_sel.status_code == 200
    assert len(good_sel.json()["channels"]) == 2

    # 6. User-2 cannot view or modify User-1's channels
    u2_headers = _headers_for("user-2")
    assert (await client.get("/api/integrations/youtube/channels", headers=u2_headers)).json()["total"] == 0
    assert (
        await client.patch(
            f"/api/integrations/youtube/channels/{gaming['id']}/preferences",
            headers=u2_headers,
            json={"default_category_id": "20"},
        )
    ).status_code == 404

    # 7. Disconnect revokes tokens
    del_res = await client.delete(
        f"/api/integrations/youtube/channels/{gaming['id']}", headers=auth_headers
    )
    assert del_res.status_code == 200
    assert len(provider.revoked_tokens) == 1


@pytest.mark.asyncio
async def test_batch_scheduling_worker_upload_and_failure_recovery(
    yt_setup, client, db_session, auth_headers
):
    provider, cfg, _task, clips = yt_setup
    await _connect_channel(client, auth_headers, "code-gaming")
    await _connect_channel(client, auth_headers, "code-ent")

    channels = (await client.get("/api/integrations/youtube/channels", headers=auth_headers)).json()["channels"]
    gaming = next(c for c in channels if c["channel_id"] == "UC_GAMING")
    ent = next(c for c in channels if c["channel_id"] == "UC_ENT")

    # Fetch & cache categories (regionCode=IN)
    cats_res = await client.get(
        "/api/integrations/youtube/categories?regionCode=IN", headers=auth_headers
    )
    assert cats_res.status_code == 200
    assert cats_res.json()["region_code"] == "IN"

    # Set default category & schedule on Gaming channel
    pref_res = await client.patch(
        f"/api/integrations/youtube/channels/{gaming['id']}/preferences",
        headers=auth_headers,
        json={
            "default_category_id": "20",
            "default_category_name": "Gaming",
            "default_timezone": "Asia/Kolkata",
            "default_interval_minutes": 120,
        },
    )
    assert pref_res.status_code == 200
    assert pref_res.json()["channel"]["preferences"]["default_category_id"] == "20"

    # Ready clips include all 4 completed clips
    ready = (await client.get("/api/integrations/youtube/ready-clips", headers=auth_headers)).json()["clips"]
    assert len(ready) == 4

    # Assign Clip 1 to BOTH Gaming and Entertainment (2 independent uploads), Clip 2 to Gaming
    tomorrow = (datetime.now(timezone.utc) + timedelta(days=1)).strftime("%Y-%m-%d")
    batch_res = await client.post(
        "/api/integrations/youtube/batches",
        headers=auth_headers,
        json={
            "name": "Multi-Channel Batch",
            "timezone": "Asia/Kolkata",
            "assignments": [
                {"clip_id": clips[0]["id"], "social_account_id": gaming["id"]},
                {"clip_id": clips[1]["id"], "social_account_id": gaming["id"]},
                {
                    "clip_id": clips[0]["id"],
                    "social_account_id": ent["id"],
                    "category_id": "24",
                    "category_name": "Entertainment",
                },
            ],
            "channel_configs": {
                gaming["id"]: {
                    "publish_mode": "scheduled",
                    "start_at": f"{tomorrow}T08:00",
                    "interval_minutes": 120,
                    "scheduling_mode": "daily_window",
                    "window_start": "08:00",
                    "window_end": "22:00",
                    "timezone": "Asia/Kolkata",
                },
                ent["id"]: {
                    "publish_mode": "scheduled",
                    "start_at": f"{tomorrow}T10:00",
                    "interval_minutes": 180,
                    "scheduling_mode": "continuous",
                    "timezone": "Asia/Kolkata",
                },
            },
        },
    )
    assert batch_res.status_code == 200
    batch = batch_res.json()["batch"]
    assert batch["status"] == "draft"
    assert len(batch["items"]) == 3
    assert len(FakeQueueAdapter.enqueued_jobs) == 0  # Nothing queued before Confirm!

    # Edit one draft item title before confirm
    first_item = batch["items"][0]
    patch_res = await client.patch(
        f"/api/integrations/youtube/items/{first_item['id']}",
        headers=auth_headers,
        json={"title": "Edited Gaming Short"},
    )
    assert patch_res.status_code == 200
    assert patch_res.json()["item"]["title"] == "Edited Gaming Short"

    # Confirm batch -> queues 3 worker jobs
    confirm_res = await client.post(
        f"/api/integrations/youtube/batches/{batch['id']}/confirm", headers=auth_headers
    )
    assert confirm_res.status_code == 200
    assert len(FakeQueueAdapter.enqueued_jobs) == 3

    # Execute worker on Gaming items (one with processing -> scheduled cron promotion)
    svc = YouTubePublisherService(
        db_session, cfg, queue_adapter=FakeQueueAdapter, provider=provider
    )
    gaming_items = [i for i in batch["items"] if i["social_account_id"] == gaming["id"]]
    provider.force_processing = True
    item_processing = await svc.process_publication_item(gaming_items[0]["id"])
    assert item_processing["status"] == "processing"
    assert item_processing["youtube_video_id"] is not None

    # Cron promotes processing -> scheduled once YouTube finishes processing
    provider.video_statuses[item_processing["youtube_video_id"]]["processingDetails"]["processingStatus"] = "succeeded"
    sync_stats = await svc.sync_active_publications()
    assert sync_stats["promoted"] == 1

    # Duplicate-prevention: retrying or re-running a scheduled item does NOT upload twice
    uploads_before = len(provider.uploads)
    again = await svc.process_publication_item(gaming_items[0]["id"])
    assert again["status"] == "scheduled"
    assert len(provider.uploads) == uploads_before

    # Channel mismatch on upload flags needs_attention (never marks scheduled)
    provider.force_processing = False
    provider.force_returned_channel_id = "UC_WRONG_CHANNEL"
    mismatched = await svc.process_publication_item(gaming_items[1]["id"])
    assert mismatched["status"] == "needs_attention"
    assert "Channel mismatch" in mismatched["last_error"]
    provider.force_returned_channel_id = None

    # Retryable failure -> backoff queued -> retry succeeds
    ent_item = next(i for i in batch["items"] if i["social_account_id"] == ent["id"])
    provider.upload_error = SocialProviderError("Temporary 503", retryable=True)
    retried = await svc.process_publication_item(ent_item["id"])
    assert retried["status"] == "queued"
    assert retried["next_retry_at"] is not None

    provider.upload_error = None
    # Clear next_retry_at for immediate test run
    await db_session.execute(
        text("UPDATE youtube_publication_items SET next_retry_at = NULL WHERE id = :id"),
        {"id": ent_item["id"]},
    )
    await db_session.commit()
    done_ent = await svc.process_publication_item(ent_item["id"])
    assert done_ent["status"] == "scheduled"

    # Quota counter reflects completed uploads
    quota = (await client.get("/api/integrations/youtube/quota", headers=auth_headers)).json()
    assert quota["uploads_today"] == 3


@pytest.mark.asyncio
async def test_postgresql_rls_blocks_cross_user_and_token_reads(
    yt_setup, client, db_session, auth_headers
):
    _, _, _, clips = yt_setup
    await _connect_channel(client, auth_headers, "code-gaming")
    channels = (await client.get("/api/integrations/youtube/channels", headers=auth_headers)).json()["channels"]
    assert len(channels) == 1
    channel_id = channels[0]["id"]

    # Create a draft batch + item for user-1 so RLS is tested on real rows
    tomorrow = (datetime.now(timezone.utc) + timedelta(days=1)).strftime("%Y-%m-%d")
    draft_res = await client.post(
        "/api/integrations/youtube/batches",
        headers=auth_headers,
        json={
            "name": "RLS Check Batch",
            "timezone": "Asia/Kolkata",
            "confirm": False,
            "assignments": [
                {"clip_id": clips[0]["id"], "social_account_id": channel_id}
            ],
            "channel_configs": {
                channel_id: {
                    "publish_mode": "scheduled",
                    "start_at": f"{tomorrow}T08:00",
                    "interval_minutes": 120,
                    "scheduling_mode": "daily_window",
                    "window_start": "08:00",
                    "window_end": "22:00",
                }
            },
        },
    )
    assert draft_res.status_code == 200

    # Create a non-superuser role within this transaction to verify real Postgres RLS policies
    await db_session.execute(
        text(
            """
            DO $$
            BEGIN
                IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rls_test_client') THEN
                    CREATE ROLE rls_test_client NOLOGIN;
                END IF;
            END $$;
            """
        )
    )
    await db_session.execute(
        text(
            "GRANT SELECT ON social_accounts, youtube_channel_preferences, youtube_publication_items, youtube_publication_batches TO rls_test_client"
        )
    )
    await db_session.execute(text("SET LOCAL ROLE rls_test_client"))

    # As user-2: zero rows visible across tokens, preferences, batches, and items
    await db_session.execute(text("SELECT set_config('request.jwt.claim.sub', 'user-2', true)"))
    assert (await db_session.execute(text("SELECT id FROM social_accounts"))).fetchall() == []
    assert (await db_session.execute(text("SELECT social_account_id FROM youtube_channel_preferences"))).fetchall() == []
    assert (await db_session.execute(text("SELECT id FROM youtube_publication_batches"))).fetchall() == []
    assert (await db_session.execute(text("SELECT id FROM youtube_publication_items"))).fetchall() == []

    # As user-1: owner sees their batches/items/preferences, NEVER direct social_accounts token rows
    await db_session.execute(text("SELECT set_config('request.jwt.claim.sub', 'user-1', true)"))
    assert (await db_session.execute(text("SELECT id FROM social_accounts"))).fetchall() == []
    assert len((await db_session.execute(text("SELECT social_account_id FROM youtube_channel_preferences"))).fetchall()) == 1
    assert len((await db_session.execute(text("SELECT id FROM youtube_publication_batches"))).fetchall()) == 1
    assert len((await db_session.execute(text("SELECT id FROM youtube_publication_items"))).fetchall()) == 1
    await db_session.rollback()
