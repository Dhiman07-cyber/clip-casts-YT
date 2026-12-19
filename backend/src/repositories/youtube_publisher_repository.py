"""Repository for Clips-Cast-YT YouTube Publishing Center tables."""

from __future__ import annotations

import json
import logging
from datetime import date, datetime, timedelta, timezone
from typing import Any, Dict, List, Optional
from uuid import uuid4
from zoneinfo import ZoneInfo

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from ..social.youtube import has_caption_scope, parse_scope_list

logger = logging.getLogger(__name__)


def _optional_bool(value: Any) -> Optional[bool]:
    if value is None:
        return None
    return bool(value)

PACIFIC_TZ = ZoneInfo("America/Los_Angeles")
LOCAL_FALLBACK_USER_ID = "local-user"

PUBLICATION_STATUSES = (
    "draft",
    "queued",
    "uploading",
    "uploaded",
    "processing",
    "scheduled",
    "publishing",
    "published",
    "failed",
    "paused",
    "cancelled",
    "connection_expired",
    "needs_attention",
)

EDITABLE_ITEM_STATUSES = ("draft", "paused", "queued")
CANCELLABLE_ITEM_STATUSES = ("draft", "queued", "paused")
PAUSABLE_ITEM_STATUSES = ("queued",)
RESUMABLE_ITEM_STATUSES = ("paused",)
RETRYABLE_ITEM_STATUSES = ("failed", "needs_attention", "connection_expired", "cancelled")

_CHANNEL_PUBLIC_COLUMNS = """
    a.id, a.user_id, a.team_id, a.provider, a.external_account_id,
    a.display_name, a.username, a.avatar_url, a.account_label,
    a.token_expires_at, a.scopes, a.metadata, a.status, a.last_error,
    a.created_at, a.updated_at, a.revoked_at, a.last_refreshed_at,
    a.last_verified_at, a.token_key_version,
    p.default_category_id, p.default_category_name, p.default_region_code,
    p.default_privacy_status, p.default_timezone, p.default_scheduling_mode,
    p.default_interval_minutes, p.default_window_start, p.default_window_end,
    p.default_max_uploads_per_day, p.notify_subscribers,
    p.default_language, p.default_subtitles_enabled,
    p.default_paid_promotion, p.default_contains_synthetic_media,
    p.default_made_for_kids
"""

_ITEM_COLUMNS = """
    i.id, i.batch_id, i.user_id, i.team_id, i.task_id, i.clip_id,
    i.social_account_id, i.expected_channel_id, i.idempotency_key, i.status,
    i.category_id, i.category_name, i.language,
    i.subtitle_content, i.subtitle_language, i.subtitle_name,
    i.subtitle_status, i.subtitle_error, i.source_title,
    i.title, i.description, i.tags,
    i.privacy_status, i.notify_subscribers,
    i.paid_promotion, i.contains_synthetic_media, i.made_for_kids,
    i.held,
    i.publish_mode, i.scheduled_at,
    i.display_timezone, i.slot_order, i.source_file_path,
    i.resumable_session_url, i.bytes_uploaded, i.total_bytes, i.upload_progress,
    i.youtube_video_id, i.youtube_video_url, i.youtube_processing_status,
    i.youtube_confirmed_publish_at, i.attempt_count, i.next_retry_at,
    i.claimed_at, i.last_error, i.published_at, i.created_at, i.updated_at,
    a.display_name AS channel_title, a.username AS channel_handle,
    a.avatar_url AS channel_avatar_url, a.status AS channel_status, a.scopes AS channel_scopes,
    c.filename AS clip_filename, c.duration AS clip_duration,
    c.hook_title AS clip_hook_title, t.status AS task_status
"""


def _iso(value: Any) -> Optional[str]:
    if value is None:
        return None
    if isinstance(value, datetime):
        return value.isoformat()
    return str(value)


def _json_value(value: Any) -> Any:
    if value is None:
        return None
    if isinstance(value, (dict, list)):
        return value
    try:
        return json.loads(value)
    except (TypeError, ValueError):
        return None


def _scope_clause(alias: str, team_id: Optional[str]) -> str:
    prefix = f"{alias}." if alias else ""
    if team_id:
        return f"{prefix}team_id = :team_id"
    return f"{prefix}user_id = :user_id AND {prefix}team_id IS NULL"


def youtube_quota_date(now: Optional[datetime] = None) -> date:
    """YouTube API quota resets at midnight Pacific Time."""
    ref = now or datetime.now(timezone.utc)
    return ref.astimezone(PACIFIC_TZ).date()


class YouTubePublisherRepository:
    """Database operations for YouTube channels, batches, items, and quota."""

    # ------------------------------------------------------------------
    # OAuth states & multi-channel pending selection
    # ------------------------------------------------------------------
    @staticmethod
    async def create_oauth_state(
        db: AsyncSession,
        *,
        state: str,
        user_id: str,
        code_verifier: Optional[str],
        redirect_uri: str,
        return_to: Optional[str] = None,
        mode: str = "connect",
        target_account_id: Optional[str] = None,
        ttl_seconds: int = 600,
        team_id: Optional[str] = None,
    ) -> None:
        expires_at = datetime.now(timezone.utc) + timedelta(seconds=ttl_seconds)
        await db.execute(
            text(
                """
                INSERT INTO social_oauth_states (
                    state, user_id, team_id, provider, code_verifier, redirect_uri,
                    return_to, mode, target_account_id, created_at, expires_at
                )
                VALUES (
                    :state, :user_id, :team_id, 'youtube', :code_verifier, :redirect_uri,
                    :return_to, :mode, :target_account_id, NOW(), :expires_at
                )
                """
            ),
            {
                "state": state,
                "user_id": user_id,
                "team_id": team_id,
                "code_verifier": code_verifier,
                "redirect_uri": redirect_uri,
                "return_to": return_to,
                "mode": mode,
                "target_account_id": target_account_id,
                "expires_at": expires_at,
            },
        )
        await db.commit()

    @staticmethod
    async def consume_oauth_state(
        db: AsyncSession, state: str
    ) -> Optional[Dict[str, Any]]:
        result = await db.execute(
            text(
                """
                DELETE FROM social_oauth_states
                WHERE state = :state AND provider = 'youtube'
                RETURNING state, user_id, team_id, provider, code_verifier,
                          redirect_uri, return_to, mode, target_account_id, expires_at
                """
            ),
            {"state": state},
        )
        row = result.fetchone()
        await db.commit()
        if not row:
            return None
        expires_at = row.expires_at
        if expires_at is not None and expires_at.tzinfo is None:
            expires_at = expires_at.replace(tzinfo=timezone.utc)
        if expires_at is not None and expires_at < datetime.now(timezone.utc):
            return None
        return {
            "state": row.state,
            "user_id": row.user_id,
            "team_id": row.team_id,
            "provider": row.provider,
            "code_verifier": row.code_verifier,
            "redirect_uri": row.redirect_uri,
            "return_to": row.return_to,
            "mode": row.mode or "connect",
            "target_account_id": row.target_account_id,
        }

    @staticmethod
    async def _ensure_local_user(db: AsyncSession, user_id: Optional[str]) -> None:
        """Ensure the built-in local-no-auth fallback user exists before FK inserts."""
        if user_id != LOCAL_FALLBACK_USER_ID:
            return
        await db.execute(
            text(
                """
                INSERT INTO users (id, name, email, "emailVerified", is_admin, "createdAt", "updatedAt")
                VALUES (:id, 'Local Creator', 'local@clipscast.local', TRUE, TRUE, NOW(), NOW())
                ON CONFLICT DO NOTHING
                """
            ),
            {"id": LOCAL_FALLBACK_USER_ID},
        )

    @staticmethod
    async def create_pending_selection(
        db: AsyncSession,
        *,
        user_id: str,
        team_id: Optional[str],
        access_token_encrypted: str,
        refresh_token_encrypted: Optional[str],
        token_expires_at: Optional[datetime],
        scopes: Optional[str],
        token_key_version: str,
        channels: List[Dict[str, Any]],
        return_to: Optional[str] = None,
        ttl_seconds: int = 600,
    ) -> str:
        selection_id = str(uuid4())
        expires_at = datetime.now(timezone.utc) + timedelta(seconds=ttl_seconds)
        await YouTubePublisherRepository._ensure_local_user(db, user_id)
        await db.execute(
            text(
                """
                INSERT INTO youtube_oauth_pending_selections (
                    id, user_id, team_id, access_token_encrypted, refresh_token_encrypted,
                    token_expires_at, scopes, token_key_version, channels, return_to,
                    created_at, expires_at
                )
                VALUES (
                    :id, :user_id, :team_id, :access_token_encrypted, :refresh_token_encrypted,
                    :token_expires_at, :scopes, :token_key_version, CAST(:channels AS jsonb),
                    :return_to, NOW(), :expires_at
                )
                """
            ),
            {
                "id": selection_id,
                "user_id": user_id,
                "team_id": team_id,
                "access_token_encrypted": access_token_encrypted,
                "refresh_token_encrypted": refresh_token_encrypted,
                "token_expires_at": token_expires_at,
                "scopes": scopes,
                "token_key_version": token_key_version,
                "channels": json.dumps(channels),
                "return_to": return_to,
                "expires_at": expires_at,
            },
        )
        await db.commit()
        return selection_id

    @staticmethod
    async def get_pending_selection(
        db: AsyncSession,
        selection_id: str,
        user_id: str,
        *,
        team_id: Optional[str] = None,
    ) -> Optional[Dict[str, Any]]:
        scope = _scope_clause("", team_id)
        result = await db.execute(
            text(
                f"""
                SELECT id, user_id, team_id, access_token_encrypted, refresh_token_encrypted,
                       token_expires_at, scopes, token_key_version, channels, return_to, expires_at
                FROM youtube_oauth_pending_selections
                WHERE id = :id AND {scope}
                """
            ),
            {"id": selection_id, "user_id": user_id, "team_id": team_id},
        )
        row = result.fetchone()
        if not row:
            return None
        expires_at = row.expires_at
        if expires_at is not None and expires_at.tzinfo is None:
            expires_at = expires_at.replace(tzinfo=timezone.utc)
        if expires_at is not None and expires_at < datetime.now(timezone.utc):
            return None
        return {
            "id": row.id,
            "user_id": row.user_id,
            "team_id": row.team_id,
            "access_token_encrypted": row.access_token_encrypted,
            "refresh_token_encrypted": row.refresh_token_encrypted,
            "token_expires_at": row.token_expires_at,
            "scopes": row.scopes,
            "token_key_version": row.token_key_version,
            "channels": _json_value(row.channels) or [],
            "return_to": row.return_to,
        }

    @staticmethod
    async def delete_pending_selection(db: AsyncSession, selection_id: str) -> None:
        await db.execute(
            text("DELETE FROM youtube_oauth_pending_selections WHERE id = :id"),
            {"id": selection_id},
        )
        await db.commit()

    # ------------------------------------------------------------------
    # Channels & preferences
    # ------------------------------------------------------------------
    @staticmethod
    async def upsert_youtube_channel(
        db: AsyncSession,
        *,
        user_id: str,
        team_id: Optional[str],
        channel_id: str,
        channel_title: str,
        custom_url: Optional[str],
        thumbnail_url: Optional[str],
        account_label: Optional[str],
        access_token_encrypted: str,
        refresh_token_encrypted: Optional[str],
        token_expires_at: Optional[datetime],
        scopes: Optional[str],
        token_key_version: str,
        default_region_code: str = "IN",
        default_timezone: str = "Asia/Kolkata",
    ) -> Dict[str, Any]:
        if team_id:
            owner_columns = "NULL, :team_id"
            conflict_target = "(team_id, provider, external_account_id) WHERE team_id IS NOT NULL"
        else:
            await YouTubePublisherRepository._ensure_local_user(db, user_id)
            owner_columns = ":user_id, NULL"
            conflict_target = "(user_id, provider, external_account_id)"

        metadata = {"channel_id": channel_id, "custom_url": custom_url}
        row = (
            await db.execute(
                text(
                    f"""
                    INSERT INTO social_accounts (
                        id, user_id, team_id, provider, external_account_id, display_name,
                        username, avatar_url, account_label, access_token_encrypted,
                        refresh_token_encrypted, token_expires_at, scopes, metadata,
                        status, last_error, created_at, updated_at, revoked_at,
                        last_refreshed_at, last_verified_at, token_key_version
                    )
                    VALUES (
                        :id, {owner_columns}, 'youtube', :channel_id, :channel_title,
                        :custom_url, :thumbnail_url, :account_label, :access_token_encrypted,
                        :refresh_token_encrypted, :token_expires_at, :scopes, CAST(:metadata AS jsonb),
                        'active', NULL, NOW(), NOW(), NULL,
                        NOW(), NOW(), :token_key_version
                    )
                    ON CONFLICT {conflict_target}
                    DO UPDATE SET
                        display_name = EXCLUDED.display_name,
                        username = EXCLUDED.username,
                        avatar_url = EXCLUDED.avatar_url,
                        account_label = COALESCE(EXCLUDED.account_label, social_accounts.account_label),
                        access_token_encrypted = EXCLUDED.access_token_encrypted,
                        refresh_token_encrypted = COALESCE(
                            EXCLUDED.refresh_token_encrypted, social_accounts.refresh_token_encrypted
                        ),
                        token_expires_at = EXCLUDED.token_expires_at,
                        scopes = EXCLUDED.scopes,
                        metadata = social_accounts.metadata || EXCLUDED.metadata,
                        status = 'active',
                        last_error = NULL,
                        revoked_at = NULL,
                        last_refreshed_at = NOW(),
                        last_verified_at = NOW(),
                        token_key_version = EXCLUDED.token_key_version,
                        api_data_purged_at = NULL,
                        updated_at = NOW()
                    RETURNING id
                    """
                ),
                {
                    "id": str(uuid4()),
                    "user_id": user_id,
                    "team_id": team_id,
                    "channel_id": channel_id,
                    "channel_title": channel_title,
                    "custom_url": custom_url,
                    "thumbnail_url": thumbnail_url,
                    "account_label": account_label,
                    "access_token_encrypted": access_token_encrypted,
                    "refresh_token_encrypted": refresh_token_encrypted,
                    "token_expires_at": token_expires_at,
                    "scopes": scopes,
                    "metadata": json.dumps(metadata),
                    "token_key_version": token_key_version,
                },
            )
        ).fetchone()
        assert row is not None
        account_id = row.id

        await db.execute(
            text(
                """
                INSERT INTO youtube_channel_preferences (
                    social_account_id, user_id, team_id, default_region_code,
                    default_timezone, created_at, updated_at
                )
                VALUES (
                    :social_account_id, :user_id, :team_id, :default_region_code,
                    :default_timezone, NOW(), NOW()
                )
                ON CONFLICT (social_account_id) DO NOTHING
                """
            ),
            {
                "social_account_id": account_id,
                "user_id": None if team_id else user_id,
                "team_id": team_id,
                "default_region_code": default_region_code,
                "default_timezone": default_timezone,
            },
        )
        await db.commit()
        channel = await YouTubePublisherRepository.get_channel(
            db, user_id, account_id, team_id=team_id
        )
        assert channel is not None
        return channel

    @staticmethod
    async def list_channels(
        db: AsyncSession,
        user_id: str,
        *,
        team_id: Optional[str] = None,
        include_revoked: bool = False,
    ) -> List[Dict[str, Any]]:
        scope = _scope_clause("a", team_id)
        revoked_clause = "" if include_revoked else "AND a.revoked_at IS NULL"
        rows = (
            await db.execute(
                text(
                    f"""
                    SELECT {_CHANNEL_PUBLIC_COLUMNS}
                    FROM social_accounts a
                    LEFT JOIN youtube_channel_preferences p ON p.social_account_id = a.id
                    WHERE {scope} AND a.provider = 'youtube' {revoked_clause}
                    ORDER BY a.created_at ASC
                    """
                ),
                {"user_id": user_id, "team_id": team_id},
            )
        ).fetchall()
        return [YouTubePublisherRepository.serialize_channel(row) for row in rows]

    @staticmethod
    async def get_channel(
        db: AsyncSession,
        user_id: str,
        account_id: str,
        *,
        team_id: Optional[str] = None,
    ) -> Optional[Dict[str, Any]]:
        scope = _scope_clause("a", team_id)
        row = (
            await db.execute(
                text(
                    f"""
                    SELECT {_CHANNEL_PUBLIC_COLUMNS}
                    FROM social_accounts a
                    LEFT JOIN youtube_channel_preferences p ON p.social_account_id = a.id
                    WHERE a.id = :id AND {scope} AND a.provider = 'youtube'
                    """
                ),
                {"id": account_id, "user_id": user_id, "team_id": team_id},
            )
        ).fetchone()
        return YouTubePublisherRepository.serialize_channel(row) if row else None

    @staticmethod
    async def get_channel_with_tokens(
        db: AsyncSession, account_id: str
    ) -> Optional[Dict[str, Any]]:
        row = (
            await db.execute(
                text(
                    f"""
                    SELECT {_CHANNEL_PUBLIC_COLUMNS},
                           a.access_token_encrypted, a.refresh_token_encrypted
                    FROM social_accounts a
                    LEFT JOIN youtube_channel_preferences p ON p.social_account_id = a.id
                    WHERE a.id = :id AND a.provider = 'youtube'
                    """
                ),
                {"id": account_id},
            )
        ).fetchone()
        if not row:
            return None
        channel = YouTubePublisherRepository.serialize_channel(row)
        channel["access_token_encrypted"] = row.access_token_encrypted
        channel["refresh_token_encrypted"] = row.refresh_token_encrypted
        return channel

    @staticmethod
    async def update_channel_tokens(
        db: AsyncSession,
        account_id: str,
        *,
        access_token_encrypted: str,
        refresh_token_encrypted: Optional[str],
        token_expires_at: Optional[datetime],
        token_key_version: str,
        scopes: Optional[str] = None,
    ) -> bool:
        row = (
            await db.execute(
                text(
                    """
                    UPDATE social_accounts
                    SET access_token_encrypted = :access_token_encrypted,
                        refresh_token_encrypted = COALESCE(
                            :refresh_token_encrypted, refresh_token_encrypted
                        ),
                        token_expires_at = :token_expires_at,
                        token_key_version = :token_key_version,
                        scopes = COALESCE(:scopes, scopes),
                        status = 'active',
                        last_error = NULL,
                        last_refreshed_at = NOW(),
                        updated_at = NOW()
                    WHERE id = :id AND revoked_at IS NULL AND provider = 'youtube'
                    RETURNING id
                    """
                ),
                {
                    "id": account_id,
                    "access_token_encrypted": access_token_encrypted,
                    "refresh_token_encrypted": refresh_token_encrypted,
                    "token_expires_at": token_expires_at,
                    "token_key_version": token_key_version,
                    "scopes": scopes,
                },
            )
        ).fetchone()
        await db.commit()
        return row is not None

    @staticmethod
    async def mark_channel_verified(
        db: AsyncSession,
        account_id: str,
        *,
        channel_title: Optional[str] = None,
        custom_url: Optional[str] = None,
        thumbnail_url: Optional[str] = None,
    ) -> None:
        await db.execute(
            text(
                """
                UPDATE social_accounts
                SET display_name = COALESCE(:channel_title, display_name),
                    username = COALESCE(:custom_url, username),
                    avatar_url = COALESCE(:thumbnail_url, avatar_url),
                    status = 'active',
                    last_error = NULL,
                    last_verified_at = NOW(),
                    last_refreshed_at = NOW(),
                    updated_at = NOW()
                WHERE id = :id AND revoked_at IS NULL AND provider = 'youtube'
                """
            ),
            {
                "id": account_id,
                "channel_title": channel_title,
                "custom_url": custom_url,
                "thumbnail_url": thumbnail_url,
            },
        )
        await db.commit()

    @staticmethod
    async def set_channel_status(
        db: AsyncSession,
        account_id: str,
        status: str,
        last_error: Optional[str],
    ) -> None:
        await db.execute(
            text(
                """
                UPDATE social_accounts
                SET status = :status, last_error = :last_error, updated_at = NOW()
                WHERE id = :id AND revoked_at IS NULL AND provider = 'youtube'
                """
            ),
            {"id": account_id, "status": status, "last_error": last_error},
        )
        if status == "reauth_required":
            await db.execute(
                text(
                    """
                    UPDATE youtube_publication_items
                    SET status = 'connection_expired',
                        last_error = :last_error,
                        updated_at = NOW()
                    WHERE social_account_id = :id AND status IN ('queued', 'paused')
                    """
                ),
                {"id": account_id, "last_error": last_error},
            )
        await db.commit()

    @staticmethod
    async def update_channel_preferences(
        db: AsyncSession,
        user_id: str,
        account_id: str,
        *,
        team_id: Optional[str] = None,
        account_label: Optional[str] = None,
        update_account_label: bool = False,
        default_category_id: Optional[str] = None,
        default_category_name: Optional[str] = None,
        update_category: bool = False,
        default_region_code: Optional[str] = None,
        default_privacy_status: Optional[str] = None,
        default_timezone: Optional[str] = None,
        default_scheduling_mode: Optional[str] = None,
        default_interval_minutes: Optional[int] = None,
        default_window_start: Optional[str] = None,
        default_window_end: Optional[str] = None,
        default_max_uploads_per_day: Optional[int] = None,
        update_max_uploads: bool = False,
        notify_subscribers: Optional[bool] = None,
        default_language: Optional[str] = None,
        update_default_language: bool = False,
        default_subtitles_enabled: Optional[bool] = None,
        default_paid_promotion: Optional[bool] = None,
        update_default_paid_promotion: bool = False,
        default_contains_synthetic_media: Optional[bool] = None,
        update_default_contains_synthetic_media: bool = False,
        default_made_for_kids: Optional[bool] = None,
        update_default_made_for_kids: bool = False,
    ) -> Optional[Dict[str, Any]]:
        existing = await YouTubePublisherRepository.get_channel(
            db, user_id, account_id, team_id=team_id
        )
        if not existing or existing.get("revoked_at"):
            return None

        if update_account_label:
            await db.execute(
                text(
                    "UPDATE social_accounts SET account_label = :label, updated_at = NOW() WHERE id = :id"
                ),
                {"id": account_id, "label": account_label},
            )

        await db.execute(
            text(
                """
                INSERT INTO youtube_channel_preferences (
                    social_account_id, user_id, team_id, created_at, updated_at
                )
                VALUES (:social_account_id, :user_id, :team_id, NOW(), NOW())
                ON CONFLICT (social_account_id) DO NOTHING
                """
            ),
            {
                "social_account_id": account_id,
                "user_id": None if team_id else user_id,
                "team_id": team_id,
            },
        )

        assignments = ["updated_at = NOW()"]
        params: Dict[str, Any] = {"id": account_id}
        if update_category:
            assignments.append("default_category_id = :default_category_id")
            assignments.append("default_category_name = :default_category_name")
            params["default_category_id"] = default_category_id
            params["default_category_name"] = default_category_name
        if default_region_code is not None:
            assignments.append("default_region_code = :default_region_code")
            params["default_region_code"] = default_region_code
        if default_privacy_status is not None:
            assignments.append("default_privacy_status = :default_privacy_status")
            params["default_privacy_status"] = default_privacy_status
        if default_timezone is not None:
            assignments.append("default_timezone = :default_timezone")
            params["default_timezone"] = default_timezone
        if default_scheduling_mode is not None:
            assignments.append("default_scheduling_mode = :default_scheduling_mode")
            params["default_scheduling_mode"] = default_scheduling_mode
        if default_interval_minutes is not None:
            assignments.append("default_interval_minutes = :default_interval_minutes")
            params["default_interval_minutes"] = default_interval_minutes
        if default_window_start is not None:
            assignments.append("default_window_start = :default_window_start")
            params["default_window_start"] = default_window_start
        if default_window_end is not None:
            assignments.append("default_window_end = :default_window_end")
            params["default_window_end"] = default_window_end
        if update_max_uploads:
            assignments.append("default_max_uploads_per_day = :default_max_uploads_per_day")
            params["default_max_uploads_per_day"] = default_max_uploads_per_day
        if notify_subscribers is not None:
            assignments.append("notify_subscribers = :notify_subscribers")
            params["notify_subscribers"] = notify_subscribers
        if update_default_language:
            assignments.append("default_language = :default_language")
            params["default_language"] = default_language
        if default_subtitles_enabled is not None:
            assignments.append("default_subtitles_enabled = :default_subtitles_enabled")
            params["default_subtitles_enabled"] = default_subtitles_enabled
        if update_default_paid_promotion:
            assignments.append("default_paid_promotion = :default_paid_promotion")
            params["default_paid_promotion"] = default_paid_promotion
        if update_default_contains_synthetic_media:
            assignments.append(
                "default_contains_synthetic_media = :default_contains_synthetic_media"
            )
            params["default_contains_synthetic_media"] = default_contains_synthetic_media
        if update_default_made_for_kids:
            assignments.append("default_made_for_kids = :default_made_for_kids")
            params["default_made_for_kids"] = default_made_for_kids

        await db.execute(
            text(
                f"UPDATE youtube_channel_preferences SET {', '.join(assignments)} WHERE social_account_id = :id"
            ),
            params,
        )
        await db.commit()
        return await YouTubePublisherRepository.get_channel(
            db, user_id, account_id, team_id=team_id
        )

    @staticmethod
    async def revoke_channel(
        db: AsyncSession,
        user_id: str,
        account_id: str,
        *,
        team_id: Optional[str] = None,
    ) -> bool:
        scope = _scope_clause("", team_id)
        row = (
            await db.execute(
                text(
                    f"""
                    UPDATE social_accounts
                    SET status = 'revoked',
                        revoked_at = NOW(),
                        access_token_encrypted = '',
                        refresh_token_encrypted = NULL,
                        updated_at = NOW()
                    WHERE id = :id AND {scope} AND provider = 'youtube' AND revoked_at IS NULL
                    RETURNING id
                    """
                ),
                {"id": account_id, "user_id": user_id, "team_id": team_id},
            )
        ).fetchone()
        if row:
            await db.execute(
                text(
                    """
                    UPDATE social_posts
                    SET status = 'cancelled',
                        error_message = 'Account disconnected before publishing',
                        updated_at = NOW()
                    WHERE social_account_id = :id AND status IN ('scheduled', 'queued')
                    """
                ),
                {"id": account_id},
            )
            await db.execute(
                text(
                    """
                    UPDATE youtube_publication_items
                    SET status = 'cancelled',
                        last_error = 'Channel disconnected before upload',
                        updated_at = NOW()
                    WHERE social_account_id = :id AND status IN ('draft', 'queued', 'paused')
                    """
                ),
                {"id": account_id},
            )
        await db.commit()
        return row is not None

    @staticmethod
    def serialize_channel(row: Any) -> Dict[str, Any]:
        return {
            "id": row.id,
            "user_id": row.user_id,
            "team_id": getattr(row, "team_id", None),
            "provider": row.provider,
            "channel_id": row.external_account_id,
            "external_account_id": row.external_account_id,
            "channel_title": row.display_name,
            "display_name": row.display_name,
            "custom_url": row.username,
            "username": row.username,
            "thumbnail_url": row.avatar_url,
            "avatar_url": row.avatar_url,
            "account_label": getattr(row, "account_label", None),
            "token_expires_at": _iso(row.token_expires_at),
            "scopes": row.scopes,
            "granted_scopes": parse_scope_list(row.scopes),
            "has_caption_scope": has_caption_scope(row.scopes),
            "caption_status": (
                "ready"
                if has_caption_scope(row.scopes)
                else "caption_permission_required"
            ),
            "metadata": _json_value(row.metadata) or {},
            "status": row.status,
            "last_error": row.last_error,
            "created_at": _iso(row.created_at),
            "updated_at": _iso(row.updated_at),
            "revoked_at": _iso(row.revoked_at),
            "last_refreshed_at": _iso(getattr(row, "last_refreshed_at", None)),
            "last_verified_at": _iso(getattr(row, "last_verified_at", None)),
            "preferences": {
                "default_category_id": getattr(row, "default_category_id", None),
                "default_category_name": getattr(row, "default_category_name", None),
                "default_region_code": getattr(row, "default_region_code", None) or "IN",
                "default_privacy_status": getattr(row, "default_privacy_status", None) or "private",
                "default_timezone": getattr(row, "default_timezone", None) or "Asia/Kolkata",
                "default_scheduling_mode": getattr(row, "default_scheduling_mode", None) or "daily_window",
                "default_interval_minutes": int(getattr(row, "default_interval_minutes", None) or 120),
                "default_window_start": getattr(row, "default_window_start", None) or "08:00",
                "default_window_end": getattr(row, "default_window_end", None) or "22:00",
                "default_max_uploads_per_day": getattr(row, "default_max_uploads_per_day", None),
                "notify_subscribers": (
                    True
                    if getattr(row, "notify_subscribers", None) is None
                    else bool(row.notify_subscribers)
                ),
                "default_language": getattr(row, "default_language", None),
                "default_subtitles_enabled": bool(
                    getattr(row, "default_subtitles_enabled", False)
                ),
                "default_paid_promotion": _optional_bool(
                    getattr(row, "default_paid_promotion", None)
                ),
                "default_contains_synthetic_media": _optional_bool(
                    getattr(row, "default_contains_synthetic_media", None)
                ),
                "default_made_for_kids": _optional_bool(
                    getattr(row, "default_made_for_kids", None)
                ),
            },
        }

    # ------------------------------------------------------------------
    # Categories cache
    # ------------------------------------------------------------------
    @staticmethod
    async def get_cached_categories(
        db: AsyncSession, region_code: str, *, max_age_hours: int = 24
    ) -> Optional[Dict[str, Any]]:
        row = (
            await db.execute(
                text(
                    """
                    SELECT region_code, categories, fetched_at
                    FROM youtube_category_cache
                    WHERE region_code = :region_code
                    """
                ),
                {"region_code": region_code.upper()},
            )
        ).fetchone()
        if not row:
            return None
        fetched_at = row.fetched_at
        if fetched_at is not None and fetched_at.tzinfo is None:
            fetched_at = fetched_at.replace(tzinfo=timezone.utc)
        stale = bool(
            fetched_at is None
            or datetime.now(timezone.utc) - fetched_at > timedelta(hours=max_age_hours)
        )
        return {
            "region_code": row.region_code,
            "categories": _json_value(row.categories) or [],
            "fetched_at": _iso(fetched_at),
            "stale": stale,
        }

    @staticmethod
    async def save_cached_categories(
        db: AsyncSession, region_code: str, categories: List[Dict[str, Any]]
    ) -> Dict[str, Any]:
        region = region_code.upper()
        await db.execute(
            text(
                """
                INSERT INTO youtube_category_cache (region_code, categories, fetched_at)
                VALUES (:region_code, CAST(:categories AS jsonb), NOW())
                ON CONFLICT (region_code)
                DO UPDATE SET
                    categories = EXCLUDED.categories,
                    fetched_at = NOW()
                """
            ),
            {"region_code": region, "categories": json.dumps(categories)},
        )
        await db.commit()
        return {
            "region_code": region,
            "categories": categories,
            "fetched_at": datetime.now(timezone.utc).isoformat(),
            "stale": False,
        }

    # ------------------------------------------------------------------
    # Ready-to-publish clips
    # ------------------------------------------------------------------
    @staticmethod
    async def list_ready_clips(
        db: AsyncSession,
        user_id: str,
        *,
        team_id: Optional[str] = None,
        task_id: Optional[str] = None,
        limit: int = 120,
    ) -> List[Dict[str, Any]]:
        scope = _scope_clause("t", team_id)
        clauses = [scope, "t.status = 'completed'", "c.file_path IS NOT NULL", "c.file_path <> ''"]
        params: Dict[str, Any] = {
            "user_id": user_id,
            "team_id": team_id,
            "limit": max(1, min(limit, 300)),
        }
        if task_id:
            clauses.append("t.id = :task_id")
            params["task_id"] = task_id

        rows = (
            await db.execute(
                text(
                    f"""
                    SELECT
                        c.id, c.task_id, c.filename, c.file_path, c.start_time, c.end_time,
                        c.duration, c.text, c.relevance_score, c.clip_order,
                        c.virality_score, c.hook_type, c.hook_title, c.created_at,
                        t.status AS task_status, t.created_at AS task_created_at,
                        t.source_metadata AS task_source_metadata,
                        s.title AS source_title, s.type AS source_type,
                        COALESCE(pub.scheduled_count, 0) AS yt_scheduled_count,
                        COALESCE(pub.published_count, 0) AS yt_published_count,
                        COALESCE(pub.queued_count, 0) AS yt_queued_count,
                        COALESCE(pub.failed_count, 0) AS yt_failed_count
                    FROM generated_clips c
                    JOIN tasks t ON t.id = c.task_id
                    LEFT JOIN sources s ON s.id = t.source_id
                    LEFT JOIN LATERAL (
                        SELECT
                            COUNT(*) FILTER (WHERE i.status = 'scheduled') AS scheduled_count,
                            COUNT(*) FILTER (WHERE i.status = 'published') AS published_count,
                            COUNT(*) FILTER (WHERE i.status IN ('queued', 'uploading', 'uploaded', 'processing', 'publishing')) AS queued_count,
                            COUNT(*) FILTER (WHERE i.status IN ('failed', 'needs_attention', 'connection_expired')) AS failed_count
                        FROM youtube_publication_items i
                        WHERE i.clip_id = c.id
                    ) pub ON TRUE
                    WHERE {' AND '.join(clauses)}
                    ORDER BY c.created_at DESC, c.clip_order ASC
                    LIMIT :limit
                    """
                ),
                params,
            )
        ).fetchall()

        results: List[Dict[str, Any]] = []
        for row in rows:
            source_meta = _json_value(getattr(row, "task_source_metadata", None)) or {}
            yt_meta = source_meta.get("youtube_publishing") if isinstance(source_meta, dict) else None
            yt_meta = yt_meta if isinstance(yt_meta, dict) else {}
            results.append(
                {
                    "id": row.id,
                    "task_id": row.task_id,
                    "filename": row.filename,
                    "file_path": row.file_path,
                    "start_time": row.start_time,
                    "end_time": row.end_time,
                    "duration": float(row.duration or 0.0),
                    "text": row.text or "",
                    "relevance_score": float(row.relevance_score or 0.0),
                    "clip_order": int(row.clip_order or 0),
                    "virality_score": row.virality_score,
                    "hook_type": row.hook_type,
                    "hook_title": row.hook_title,
                    "created_at": _iso(row.created_at),
                    "task_status": row.task_status,
                    "source_title": row.source_title,
                    "source_type": row.source_type,
                    "youtube_category_id": yt_meta.get("category_id"),
                    "youtube_category_name": yt_meta.get("category_name"),
                    "youtube_language": yt_meta.get("language"),
                    "youtube_channel_ids": yt_meta.get("channel_ids") or [],
                    "youtube_status_counts": {
                        "scheduled": int(row.yt_scheduled_count or 0),
                        "published": int(row.yt_published_count or 0),
                        "in_progress": int(row.yt_queued_count or 0),
                        "failed": int(row.yt_failed_count or 0),
                    },
                }
            )
        return results

    # ------------------------------------------------------------------
    # Batches & publication items
    # ------------------------------------------------------------------
    @staticmethod
    async def create_batch_with_items(
        db: AsyncSession,
        *,
        batch_id: str,
        user_id: str,
        team_id: Optional[str],
        name: Optional[str],
        status: str,
        tz_name: str,
        channel_configs: Dict[str, Any],
        items: List[Dict[str, Any]],
        confirmed: bool = False,
    ) -> Dict[str, Any]:
        await YouTubePublisherRepository._ensure_local_user(db, user_id)
        await db.execute(
            text(
                """
                INSERT INTO youtube_publication_batches (
                    id, user_id, team_id, name, status, timezone,
                    channel_configs, total_items, confirmed_at, created_at, updated_at
                )
                VALUES (
                    :id, :user_id, :team_id, :name, :status, :timezone,
                    CAST(:channel_configs AS jsonb), :total_items,
                    CASE WHEN :confirmed THEN NOW() ELSE NULL END,
                    NOW(), NOW()
                )
                """
            ),
            {
                "id": batch_id,
                "user_id": user_id,
                "team_id": team_id,
                "name": name,
                "status": status,
                "timezone": tz_name,
                "channel_configs": json.dumps(channel_configs or {}, default=str),
                "total_items": len(items),
                "confirmed": confirmed,
            },
        )

        for item in items:
            await db.execute(
                text(
                    """
                    INSERT INTO youtube_publication_items (
                        id, batch_id, user_id, team_id, task_id, clip_id,
                        social_account_id, expected_channel_id, idempotency_key,
                        status, category_id, category_name, language,
                        subtitle_content, subtitle_language, subtitle_name,
                        subtitle_status, source_title,
                        title, description, tags,
                        privacy_status, notify_subscribers,
                        paid_promotion, contains_synthetic_media, made_for_kids,
                        held,
                        publish_mode, scheduled_at,
                        display_timezone, slot_order, source_file_path, created_at, updated_at
                    )
                    VALUES (
                        :id, :batch_id, :user_id, :team_id, :task_id, :clip_id,
                        :social_account_id, :expected_channel_id, :idempotency_key,
                        :status, :category_id, :category_name, :language,
                        :subtitle_content, :subtitle_language, :subtitle_name,
                        :subtitle_status, :source_title,
                        :title, :description, :tags,
                        :privacy_status, :notify_subscribers,
                        :paid_promotion, :contains_synthetic_media, :made_for_kids,
                        :held,
                        :publish_mode, :scheduled_at,
                        :display_timezone, :slot_order, :source_file_path, NOW(), NOW()
                    )
                    """
                ),
                {
                    "id": item["id"],
                    "batch_id": batch_id,
                    "user_id": user_id,
                    "team_id": team_id,
                    "task_id": item.get("task_id"),
                    "clip_id": item.get("clip_id"),
                    "social_account_id": item["social_account_id"],
                    "expected_channel_id": item["expected_channel_id"],
                    "idempotency_key": item["idempotency_key"],
                    "status": item["status"],
                    "category_id": item.get("category_id"),
                    "category_name": item.get("category_name"),
                    "language": item.get("language"),
                    "subtitle_content": item.get("subtitle_content"),
                    "subtitle_language": item.get("subtitle_language"),
                    "subtitle_name": item.get("subtitle_name"),
                    "subtitle_status": item.get("subtitle_status"),
                    "source_title": item.get("source_title"),
                    "title": item["title"],
                    "description": item.get("description") or "",
                    "tags": list(item.get("tags") or []),
                    "privacy_status": item.get("privacy_status") or "private",
                    "notify_subscribers": bool(item.get("notify_subscribers", True)),
                    "paid_promotion": item.get("paid_promotion"),
                    "contains_synthetic_media": item.get("contains_synthetic_media"),
                    "made_for_kids": item.get("made_for_kids"),
                    "held": item.get("held"),
                    "publish_mode": item.get("publish_mode") or "scheduled",
                    "scheduled_at": item.get("scheduled_at"),
                    "display_timezone": item.get("display_timezone") or tz_name,
                    "slot_order": int(item.get("slot_order") or 0),
                    "source_file_path": item.get("source_file_path"),
                },
            )
        await db.commit()
        batch = await YouTubePublisherRepository.get_batch(
            db, user_id, batch_id, team_id=team_id
        )
        assert batch is not None
        return batch

    @staticmethod
    async def get_batch(
        db: AsyncSession,
        user_id: str,
        batch_id: str,
        *,
        team_id: Optional[str] = None,
    ) -> Optional[Dict[str, Any]]:
        scope = _scope_clause("", team_id)
        row = (
            await db.execute(
                text(
                    f"""
                    SELECT id, user_id, team_id, name, status, timezone,
                           channel_configs, total_items, confirmed_at, created_at, updated_at
                    FROM youtube_publication_batches
                    WHERE id = :id AND {scope}
                    """
                ),
                {"id": batch_id, "user_id": user_id, "team_id": team_id},
            )
        ).fetchone()
        if not row:
            return None
        items = await YouTubePublisherRepository.list_items(
            db, user_id, team_id=team_id, batch_id=batch_id, limit=500
        )
        return {
            "id": row.id,
            "user_id": row.user_id,
            "team_id": row.team_id,
            "name": row.name,
            "status": row.status,
            "timezone": row.timezone,
            "channel_configs": _json_value(row.channel_configs) or {},
            "total_items": len(items),
            "confirmed_at": _iso(row.confirmed_at),
            "created_at": _iso(row.created_at),
            "updated_at": _iso(row.updated_at),
            "items": items,
        }

    @staticmethod
    async def list_batches(
        db: AsyncSession,
        user_id: str,
        *,
        team_id: Optional[str] = None,
        limit: int = 30,
    ) -> List[Dict[str, Any]]:
        scope = _scope_clause("b", team_id)
        rows = (
            await db.execute(
                text(
                    f"""
                    SELECT
                        b.id, b.user_id, b.team_id, b.name, b.status, b.timezone,
                        b.total_items, b.confirmed_at, b.created_at, b.updated_at,
                        COUNT(i.id) AS item_count,
                        COUNT(i.id) FILTER (WHERE i.status = 'draft') AS draft_count,
                        COUNT(i.id) FILTER (WHERE i.status IN ('queued', 'uploading', 'uploaded', 'processing', 'publishing')) AS active_count,
                        COUNT(i.id) FILTER (WHERE i.status = 'scheduled') AS scheduled_count,
                        COUNT(i.id) FILTER (WHERE i.status = 'published') AS published_count,
                        COUNT(i.id) FILTER (WHERE i.status IN ('failed', 'needs_attention', 'connection_expired')) AS failed_count,
                        COUNT(i.id) FILTER (WHERE i.status = 'paused') AS paused_count
                    FROM youtube_publication_batches b
                    LEFT JOIN youtube_publication_items i ON i.batch_id = b.id
                    WHERE {scope}
                    GROUP BY b.id
                    ORDER BY b.created_at DESC
                    LIMIT :limit
                    """
                ),
                {"user_id": user_id, "team_id": team_id, "limit": max(1, min(limit, 100))},
            )
        ).fetchall()
        return [
            {
                "id": row.id,
                "user_id": row.user_id,
                "team_id": row.team_id,
                "name": row.name,
                "status": row.status,
                "timezone": row.timezone,
                "total_items": int(row.item_count or row.total_items or 0),
                "confirmed_at": _iso(row.confirmed_at),
                "created_at": _iso(row.created_at),
                "updated_at": _iso(row.updated_at),
                "counts": {
                    "draft": int(row.draft_count or 0),
                    "active": int(row.active_count or 0),
                    "scheduled": int(row.scheduled_count or 0),
                    "published": int(row.published_count or 0),
                    "failed": int(row.failed_count or 0),
                    "paused": int(row.paused_count or 0),
                },
            }
            for row in rows
        ]

    @staticmethod
    async def confirm_batch_items(
        db: AsyncSession,
        user_id: str,
        batch_id: str,
        *,
        team_id: Optional[str] = None,
    ) -> List[str]:
        scope = _scope_clause("", team_id)
        item_rows = (
            await db.execute(
                text(
                    f"""
                    UPDATE youtube_publication_items
                    SET status = 'queued', updated_at = NOW()
                    WHERE batch_id = :batch_id AND {scope} AND status = 'draft'
                      AND (held IS NOT TRUE)
                    RETURNING id
                    """
                ),
                {"batch_id": batch_id, "user_id": user_id, "team_id": team_id},
            )
        ).fetchall()
        await db.execute(
            text(
                f"""
                UPDATE youtube_publication_batches
                SET status = 'active', confirmed_at = COALESCE(confirmed_at, NOW()), updated_at = NOW()
                WHERE id = :batch_id AND {scope} AND status = 'draft'
                """
            ),
            {"batch_id": batch_id, "user_id": user_id, "team_id": team_id},
        )
        await db.commit()
        return [row.id for row in item_rows]

    @staticmethod
    async def pause_batch_items(
        db: AsyncSession, user_id: str, batch_id: str, *, team_id: Optional[str] = None
    ) -> int:
        scope = _scope_clause("", team_id)
        rows = (
            await db.execute(
                text(
                    f"""
                    UPDATE youtube_publication_items
                    SET status = 'paused', updated_at = NOW()
                    WHERE batch_id = :batch_id AND {scope} AND status = 'queued'
                    RETURNING id
                    """
                ),
                {"batch_id": batch_id, "user_id": user_id, "team_id": team_id},
            )
        ).fetchall()
        await db.execute(
            text(
                f"""
                UPDATE youtube_publication_batches
                SET status = 'paused', updated_at = NOW()
                WHERE id = :batch_id AND {scope} AND status IN ('active', 'draft')
                """
            ),
            {"batch_id": batch_id, "user_id": user_id, "team_id": team_id},
        )
        await db.commit()
        return len(rows)

    @staticmethod
    async def resume_batch_items(
        db: AsyncSession, user_id: str, batch_id: str, *, team_id: Optional[str] = None
    ) -> List[str]:
        scope = _scope_clause("", team_id)
        rows = (
            await db.execute(
                text(
                    f"""
                    UPDATE youtube_publication_items
                    SET status = 'queued', next_retry_at = NULL, updated_at = NOW()
                    WHERE batch_id = :batch_id AND {scope} AND status = 'paused'
                    RETURNING id
                    """
                ),
                {"batch_id": batch_id, "user_id": user_id, "team_id": team_id},
            )
        ).fetchall()
        await db.execute(
            text(
                f"""
                UPDATE youtube_publication_batches
                SET status = 'active', updated_at = NOW()
                WHERE id = :batch_id AND {scope} AND status = 'paused'
                """
            ),
            {"batch_id": batch_id, "user_id": user_id, "team_id": team_id},
        )
        await db.commit()
        return [row.id for row in rows]

    @staticmethod
    async def cancel_batch_items(
        db: AsyncSession, user_id: str, batch_id: str, *, team_id: Optional[str] = None
    ) -> int:
        scope = _scope_clause("", team_id)
        rows = (
            await db.execute(
                text(
                    f"""
                    UPDATE youtube_publication_items
                    SET status = 'cancelled', updated_at = NOW()
                    WHERE batch_id = :batch_id AND {scope}
                      AND status IN ('draft', 'queued', 'paused')
                    RETURNING id
                    """
                ),
                {"batch_id": batch_id, "user_id": user_id, "team_id": team_id},
            )
        ).fetchall()
        await db.execute(
            text(
                f"""
                UPDATE youtube_publication_batches
                SET status = 'cancelled', updated_at = NOW()
                WHERE id = :batch_id AND {scope} AND status IN ('draft', 'active', 'paused')
                """
            ),
            {"batch_id": batch_id, "user_id": user_id, "team_id": team_id},
        )
        await db.commit()
        return len(rows)

    @staticmethod
    async def list_items(
        db: AsyncSession,
        user_id: str,
        *,
        team_id: Optional[str] = None,
        batch_id: Optional[str] = None,
        social_account_id: Optional[str] = None,
        statuses: Optional[List[str]] = None,
        limit: int = 200,
    ) -> List[Dict[str, Any]]:
        clauses = [_scope_clause("i", team_id)]
        params: Dict[str, Any] = {
            "user_id": user_id,
            "team_id": team_id,
            "limit": max(1, min(limit, 500)),
        }
        if batch_id:
            clauses.append("i.batch_id = :batch_id")
            params["batch_id"] = batch_id
        if social_account_id:
            clauses.append("i.social_account_id = :social_account_id")
            params["social_account_id"] = social_account_id
        if statuses:
            clauses.append("i.status = ANY(CAST(:statuses AS text[]))")
            params["statuses"] = list(statuses)

        rows = (
            await db.execute(
                text(
                    f"""
                    SELECT {_ITEM_COLUMNS}
                    FROM youtube_publication_items i
                    LEFT JOIN social_accounts a ON a.id = i.social_account_id
                    LEFT JOIN generated_clips c ON c.id = i.clip_id
                    LEFT JOIN tasks t ON t.id = i.task_id
                    WHERE {' AND '.join(clauses)}
                    ORDER BY COALESCE(i.scheduled_at, i.created_at) ASC, i.slot_order ASC
                    LIMIT :limit
                    """
                ),
                params,
            )
        ).fetchall()
        return [YouTubePublisherRepository.serialize_item(row) for row in rows]

    @staticmethod
    async def get_item(
        db: AsyncSession,
        item_id: str,
        *,
        user_id: Optional[str] = None,
        team_id: Optional[str] = None,
    ) -> Optional[Dict[str, Any]]:
        clauses = ["i.id = :id"]
        params: Dict[str, Any] = {"id": item_id}
        if user_id is not None:
            clauses.append(_scope_clause("i", team_id))
            params["user_id"] = user_id
            params["team_id"] = team_id
        row = (
            await db.execute(
                text(
                    f"""
                    SELECT {_ITEM_COLUMNS}
                    FROM youtube_publication_items i
                    LEFT JOIN social_accounts a ON a.id = i.social_account_id
                    LEFT JOIN generated_clips c ON c.id = i.clip_id
                    LEFT JOIN tasks t ON t.id = i.task_id
                    WHERE {' AND '.join(clauses)}
                    """
                ),
                params,
            )
        ).fetchone()
        return YouTubePublisherRepository.serialize_item(row) if row else None

    @staticmethod
    async def update_item_fields(
        db: AsyncSession,
        user_id: str,
        item_id: str,
        *,
        fields: Dict[str, Any],
        team_id: Optional[str] = None,
    ) -> Optional[Dict[str, Any]]:
        allowed = {
            "title",
            "description",
            "tags",
            "category_id",
            "category_name",
            "language",
            "subtitle_content",
            "subtitle_language",
            "subtitle_name",
            "subtitle_status",
            "privacy_status",
            "notify_subscribers",
            "paid_promotion",
            "contains_synthetic_media",
            "made_for_kids",
            "publish_mode",
            "scheduled_at",
            "display_timezone",
        }
        unknown = set(fields) - allowed
        if unknown:
            raise ValueError(f"Cannot edit item fields: {sorted(unknown)}")
        if not fields:
            return await YouTubePublisherRepository.get_item(
                db, item_id, user_id=user_id, team_id=team_id
            )
        scope = _scope_clause("", team_id)
        params: Dict[str, Any] = {"id": item_id, "user_id": user_id, "team_id": team_id}
        assignments = ["updated_at = NOW()"]
        for col, val in fields.items():
            params[col] = list(val or []) if col == "tags" else val
            assignments.append(f"{col} = :{col}")

        row = (
            await db.execute(
                text(
                    f"""
                    UPDATE youtube_publication_items
                    SET {', '.join(assignments)}
                    WHERE id = :id AND {scope} AND status IN ('draft', 'paused', 'queued')
                    RETURNING id
                    """
                ),
                params,
            )
        ).fetchone()
        await db.commit()
        if not row:
            return None
        return await YouTubePublisherRepository.get_item(
            db, item_id, user_id=user_id, team_id=team_id
        )

    @staticmethod
    async def update_item_caption_fields(
        db: AsyncSession,
        user_id: str,
        item_id: str,
        *,
        fields: Dict[str, Any],
        team_id: Optional[str] = None,
    ) -> Optional[Dict[str, Any]]:
        """Update caption-related fields on a publication item regardless of status.

        Used after successful captions.insert to persist subtitle metadata on
        published or scheduled videos.
        """
        allowed = {
            "subtitle_content",
            "subtitle_language",
            "subtitle_name",
            "subtitle_status",
        }
        unknown = set(fields) - allowed
        if unknown:
            raise ValueError(f"Cannot edit caption fields: {sorted(unknown)}")
        if not fields:
            return await YouTubePublisherRepository.get_item(
                db, item_id, user_id=user_id, team_id=team_id
            )
        scope = _scope_clause("", team_id)
        params: Dict[str, Any] = {"id": item_id, "user_id": user_id, "team_id": team_id}
        assignments = ["updated_at = NOW()"]
        for col, val in fields.items():
            params[col] = val
            assignments.append(f"{col} = :{col}")

        row = (
            await db.execute(
                text(
                    f"""
                    UPDATE youtube_publication_items
                    SET {', '.join(assignments)}
                    WHERE id = :id AND {scope}
                    RETURNING id
                    """
                ),
                params,
            )
        ).fetchone()
        await db.commit()
        if not row:
            return None
        return await YouTubePublisherRepository.get_item(
            db, item_id, user_id=user_id, team_id=team_id
        )

    @staticmethod
    async def transition_item_status(
        db: AsyncSession,
        user_id: str,
        item_id: str,
        *,
        from_statuses: tuple[str, ...],
        to_status: str,
        clear_error: bool = True,
        team_id: Optional[str] = None,
    ) -> Optional[Dict[str, Any]]:
        scope = _scope_clause("", team_id)
        error_sql = ", last_error = NULL" if clear_error else ""
        retry_sql = ", next_retry_at = NULL" if to_status == "queued" else ""
        row = (
            await db.execute(
                text(
                    f"""
                    UPDATE youtube_publication_items
                    SET status = :to_status, updated_at = NOW() {error_sql} {retry_sql}
                    WHERE id = :id AND {scope}
                      AND status = ANY(CAST(:from_statuses AS text[]))
                    RETURNING id
                    """
                ),
                {
                    "id": item_id,
                    "user_id": user_id,
                    "team_id": team_id,
                    "to_status": to_status,
                    "from_statuses": list(from_statuses),
                },
            )
        ).fetchone()
        await db.commit()
        if not row:
            return None
        return await YouTubePublisherRepository.get_item(
            db, item_id, user_id=user_id, team_id=team_id
        )

    @staticmethod
    async def delete_item(
        db: AsyncSession,
        user_id: str,
        item_id: str,
        *,
        team_id: Optional[str] = None,
    ) -> bool:
        scope = _scope_clause("", team_id)
        row = (
            await db.execute(
                text(
                    f"""
                    DELETE FROM youtube_publication_items
                    WHERE id = :id AND {scope}
                      AND status NOT IN ('queued', 'uploading', 'uploaded', 'processing', 'publishing')
                    RETURNING id
                    """
                ),
                {"id": item_id, "user_id": user_id, "team_id": team_id},
            )
        ).fetchone()
        await db.commit()
        return row is not None

    # ------------------------------------------------------------------
    # Worker claiming, progress, attempts, and status sync
    # ------------------------------------------------------------------
    @staticmethod
    async def claim_item_for_upload(
        db: AsyncSession, item_id: str
    ) -> Optional[Dict[str, Any]]:
        """Atomically move a queued item into ``uploading``."""
        row = (
            await db.execute(
                text(
                    """
                    UPDATE youtube_publication_items
                    SET status = 'uploading',
                        attempt_count = attempt_count + 1,
                        claimed_at = NOW(),
                        next_retry_at = NULL,
                        last_error = NULL,
                        source_file_path = COALESCE(
                            (SELECT c.file_path FROM generated_clips c WHERE c.id = youtube_publication_items.clip_id),
                            source_file_path
                        ),
                        updated_at = NOW()
                    WHERE id = :id
                      AND status = 'queued'
                      AND (next_retry_at IS NULL OR next_retry_at <= NOW())
                    RETURNING id
                    """
                ),
                {"id": item_id},
            )
        ).fetchone()
        await db.commit()
        if not row:
            return None
        return await YouTubePublisherRepository.get_item(db, item_id)

    @staticmethod
    async def update_item_upload_state(
        db: AsyncSession,
        item_id: str,
        **fields: Any,
    ) -> None:
        allowed = {
            "status",
            "source_file_path",
            "resumable_session_url",
            "bytes_uploaded",
            "total_bytes",
            "upload_progress",
            "youtube_video_id",
            "youtube_video_url",
            "youtube_processing_status",
            "youtube_confirmed_publish_at",
            "subtitle_status",
            "subtitle_error",
            "next_retry_at",
            "last_error",
            "published_at",
        }
        unknown = set(fields) - allowed
        if unknown:
            raise ValueError(f"Unknown item upload state columns: {sorted(unknown)}")
        if not fields:
            return
        assignments = ["updated_at = NOW()"]
        params: Dict[str, Any] = {"id": item_id}
        for col, val in fields.items():
            assignments.append(f"{col} = :{col}")
            params[col] = val
        await db.execute(
            text(f"UPDATE youtube_publication_items SET {', '.join(assignments)} WHERE id = :id"),
            params,
        )
        await db.commit()

    @staticmethod
    async def create_upload_attempt(
        db: AsyncSession, *, item_id: str, attempt_number: int
    ) -> str:
        attempt_id = str(uuid4())
        await db.execute(
            text(
                """
                INSERT INTO youtube_upload_attempts (
                    id, item_id, attempt_number, status, started_at
                )
                VALUES (:id, :item_id, :attempt_number, 'started', NOW())
                """
            ),
            {"id": attempt_id, "item_id": item_id, "attempt_number": attempt_number},
        )
        await db.commit()
        return attempt_id

    @staticmethod
    async def finish_upload_attempt(
        db: AsyncSession,
        attempt_id: str,
        *,
        status: str,
        bytes_uploaded: int = 0,
        http_status: Optional[int] = None,
        error_code: Optional[str] = None,
        error_message: Optional[str] = None,
    ) -> None:
        await db.execute(
            text(
                """
                UPDATE youtube_upload_attempts
                SET status = :status,
                    bytes_uploaded = :bytes_uploaded,
                    http_status = :http_status,
                    error_code = :error_code,
                    error_message = :error_message,
                    finished_at = NOW()
                WHERE id = :id
                """
            ),
            {
                "id": attempt_id,
                "status": status,
                "bytes_uploaded": bytes_uploaded,
                "http_status": http_status,
                "error_code": error_code,
                "error_message": error_message,
            },
        )
        await db.commit()

    @staticmethod
    async def list_channel_scheduled_times(
        db: AsyncSession,
        social_account_id: str,
    ) -> List[datetime]:
        """Return scheduled UTC timestamps for active/queued/scheduled items on a channel."""
        try:
            rows = (
                await db.execute(
                    text(
                        """
                        SELECT scheduled_at
                        FROM youtube_publication_items
                        WHERE social_account_id = :social_account_id
                          AND status IN ('queued', 'uploading', 'uploaded', 'processing', 'publishing', 'scheduled')
                          AND scheduled_at IS NOT NULL
                          AND scheduled_at >= NOW() - INTERVAL '1 day'
                        ORDER BY scheduled_at ASC
                        LIMIT 500
                        """
                    ),
                    {"social_account_id": social_account_id},
                )
            ).fetchall()
        except Exception:  # noqa: BLE001
            return []
        out: List[datetime] = []
        for row in rows:
            dt = getattr(row, "scheduled_at", None)
            if isinstance(dt, datetime):
                out.append(dt.replace(tzinfo=timezone.utc) if dt.tzinfo is None else dt.astimezone(timezone.utc))
        return out

    @staticmethod
    async def list_items_for_status_sync(
        db: AsyncSession,
        *,
        limit: int = 100,
        user_id: Optional[str] = None,
        team_id: Optional[str] = None,
    ) -> List[Dict[str, Any]]:
        """Items in ``uploaded``/``processing`` or due ``scheduled`` needing reconciliation.

        Future scheduled items are deliberately excluded so read-only status
        refresh never touches or removes upcoming publications.
        """
        clauses = [
            "i.youtube_video_id IS NOT NULL",
            "i.social_account_id IS NOT NULL",
            "a.revoked_at IS NULL",
            "a.status = 'active'",
            """(
                i.status IN ('uploaded', 'processing')
                OR (i.status = 'scheduled' AND i.scheduled_at IS NOT NULL AND i.scheduled_at <= NOW())
            )""",
        ]
        params: Dict[str, Any] = {"limit": limit}
        if user_id is not None:
            clauses.append(_scope_clause("i", team_id))
            params["user_id"] = user_id
            params["team_id"] = team_id
        rows = (
            await db.execute(
                text(
                    f"""
                    SELECT {_ITEM_COLUMNS}
                    FROM youtube_publication_items i
                    LEFT JOIN social_accounts a ON a.id = i.social_account_id
                    LEFT JOIN generated_clips c ON c.id = i.clip_id
                    LEFT JOIN tasks t ON t.id = i.task_id
                    WHERE {' AND '.join(clauses)}
                    ORDER BY i.updated_at ASC
                    LIMIT :limit
                    """
                ),
                params,
            )
        ).fetchall()
        return [YouTubePublisherRepository.serialize_item(row) for row in rows]

    @staticmethod
    async def list_due_retry_items(
        db: AsyncSession, *, limit: int = 50
    ) -> List[Dict[str, Any]]:
        rows = (
            await db.execute(
                text(
                    f"""
                    SELECT {_ITEM_COLUMNS}
                    FROM youtube_publication_items i
                    LEFT JOIN social_accounts a ON a.id = i.social_account_id
                    LEFT JOIN generated_clips c ON c.id = i.clip_id
                    LEFT JOIN tasks t ON t.id = i.task_id
                    WHERE i.status = 'queued'
                      AND i.next_retry_at IS NOT NULL
                      AND i.next_retry_at <= NOW()
                    ORDER BY i.next_retry_at ASC
                    LIMIT :limit
                    """
                ),
                {"limit": limit},
            )
        ).fetchall()
        return [YouTubePublisherRepository.serialize_item(row) for row in rows]

    @staticmethod
    async def fail_stale_uploading_items(
        db: AsyncSession,
        *,
        older_than_seconds: int = 7200,
        user_id: Optional[str] = None,
        team_id: Optional[str] = None,
    ) -> List[str]:
        params: Dict[str, Any] = {"seconds": older_than_seconds}
        scope_sql = ""
        if user_id is not None:
            scope_sql = f" AND {_scope_clause('', team_id)}"
            params["user_id"] = user_id
            params["team_id"] = team_id
        rows = (
            await db.execute(
                text(
                    f"""
                    UPDATE youtube_publication_items
                    SET status = 'needs_attention',
                        last_error = 'Upload worker stopped before reporting completion. Retry to verify session status safely.',
                        updated_at = NOW()
                    WHERE status = 'uploading'
                      AND COALESCE(claimed_at, updated_at) < NOW() - make_interval(secs => CAST(:seconds AS integer)){scope_sql}
                    RETURNING id
                    """
                ),
                params,
            )
        ).fetchall()
        await db.commit()
        return [row.id for row in rows]

    @staticmethod
    def serialize_item(row: Any) -> Dict[str, Any]:
        return {
            "id": row.id,
            "batch_id": row.batch_id,
            "user_id": row.user_id,
            "team_id": getattr(row, "team_id", None),
            "task_id": row.task_id,
            "clip_id": row.clip_id,
            "social_account_id": row.social_account_id,
            "expected_channel_id": row.expected_channel_id,
            "idempotency_key": row.idempotency_key,
            "status": row.status,
            "category_id": row.category_id,
            "category_name": row.category_name,
            "language": getattr(row, "language", None),
            "subtitle_content": getattr(row, "subtitle_content", None),
            "subtitle_language": getattr(row, "subtitle_language", None),
            "subtitle_name": getattr(row, "subtitle_name", None),
            "subtitle_status": getattr(row, "subtitle_status", None),
            "subtitle_error": getattr(row, "subtitle_error", None),
            "has_subtitles": bool(getattr(row, "subtitle_content", None)),
            "source_title": getattr(row, "source_title", None),
            "title": row.title,
            "description": row.description or "",
            "tags": list(row.tags or []),
            "privacy_status": row.privacy_status,
            "notify_subscribers": bool(row.notify_subscribers),
            "paid_promotion": _optional_bool(getattr(row, "paid_promotion", None)),
            "contains_synthetic_media": _optional_bool(
                getattr(row, "contains_synthetic_media", None)
            ),
            "made_for_kids": _optional_bool(getattr(row, "made_for_kids", None)),
            "held": _optional_bool(getattr(row, "held", None)),
            "publish_mode": row.publish_mode,
            "scheduled_at": _iso(row.scheduled_at),
            "display_timezone": row.display_timezone,
            "slot_order": int(row.slot_order or 0),
            "source_file_path": row.source_file_path,
            "has_resumable_session": bool(getattr(row, "resumable_session_url", None)),
            "bytes_uploaded": int(getattr(row, "bytes_uploaded", 0) or 0),
            "total_bytes": getattr(row, "total_bytes", None),
            "upload_progress": int(getattr(row, "upload_progress", 0) or 0),
            "youtube_video_id": row.youtube_video_id,
            "youtube_video_url": row.youtube_video_url,
            "youtube_processing_status": row.youtube_processing_status,
            "youtube_confirmed_publish_at": _iso(row.youtube_confirmed_publish_at),
            "attempt_count": int(row.attempt_count or 0),
            "next_retry_at": _iso(row.next_retry_at),
            "claimed_at": _iso(row.claimed_at),
            "last_error": row.last_error,
            "published_at": _iso(row.published_at),
            "created_at": _iso(row.created_at),
            "updated_at": _iso(row.updated_at),
            "channel": {
                "title": getattr(row, "channel_title", None),
                "handle": getattr(row, "channel_handle", None),
                "avatar_url": getattr(row, "channel_avatar_url", None),
                "status": getattr(row, "channel_status", None),
                "has_caption_scope": has_caption_scope(getattr(row, "channel_scopes", None)),
            },
            "clip": {
                "filename": getattr(row, "clip_filename", None) or getattr(row, "source_title", None),
                "duration": getattr(row, "clip_duration", None),
                "hook_title": getattr(row, "clip_hook_title", None) or getattr(row, "source_title", None),
                "task_status": getattr(row, "task_status", None),
            },
        }

    # ------------------------------------------------------------------
    # Daily quota counter
    # ------------------------------------------------------------------
    @staticmethod
    async def get_daily_quota(
        db: AsyncSession,
        *,
        daily_upload_limit: int = 100,
        quota_date: Optional[date] = None,
    ) -> Dict[str, Any]:
        target_date = quota_date or youtube_quota_date()
        row = (
            await db.execute(
                text(
                    """
                    SELECT uploads_count, estimated_units, updated_at
                    FROM youtube_quota_daily
                    WHERE quota_date = :quota_date AND scope_key = 'project'
                    """
                ),
                {"quota_date": target_date},
            )
        ).fetchone()
        used_uploads = int(row.uploads_count or 0) if row else 0
        used_units = int(row.estimated_units or 0) if row else 0
        pending_row = (
            await db.execute(
                text(
                    """
                    SELECT COUNT(*) AS pending_count
                    FROM youtube_publication_items
                    WHERE status IN ('queued', 'uploading', 'paused')
                    """
                )
            )
        ).fetchone()
        pending_uploads = int(pending_row.pending_count or 0) if pending_row else 0
        remaining = max(0, daily_upload_limit - used_uploads)
        return {
            "quota_date_pacific": target_date.isoformat(),
            "daily_upload_limit": daily_upload_limit,
            "uploads_today": used_uploads,
            "pending_uploads": pending_uploads,
            "remaining_uploads": remaining,
            "estimated_units_today": used_units,
            "quota_source": "app_tracked_estimate",
            "is_estimate": True,
            "quota_note": (
                "Tracked locally by Clips-Cast-YT against the configured daily project allowance "
                f"({daily_upload_limit} uploads/day). Actual remaining YouTube Data API quota depends "
                "on your Google Cloud project quota configuration and shared clients."
            ),
            "updated_at": _iso(row.updated_at) if row else None,
        }

    @staticmethod
    async def increment_daily_quota(
        db: AsyncSession,
        *,
        uploads: int = 1,
        units: int = 1600,
        quota_date: Optional[date] = None,
    ) -> None:
        target_date = quota_date or youtube_quota_date()
        await db.execute(
            text(
                """
                INSERT INTO youtube_quota_daily (
                    quota_date, scope_key, uploads_count, estimated_units, updated_at
                )
                VALUES (:quota_date, 'project', :uploads, :units, NOW())
                ON CONFLICT (quota_date, scope_key)
                DO UPDATE SET
                    uploads_count = youtube_quota_daily.uploads_count + EXCLUDED.uploads_count,
                    estimated_units = youtube_quota_daily.estimated_units + EXCLUDED.estimated_units,
                    updated_at = NOW()
                """
            ),
            {"quota_date": target_date, "uploads": uploads, "units": units},
        )
        await db.commit()
