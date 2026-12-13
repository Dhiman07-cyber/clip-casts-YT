"""Service layer for Clips-Cast-YT YouTube Publishing Center."""

from __future__ import annotations

import base64
import hashlib
import logging
import os
import secrets
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional
from uuid import uuid4

from sqlalchemy.ext.asyncio import AsyncSession

from ..config import Config, get_config
from ..media.upload_ingest import foreign_upload, materialize_stored_upload
from ..media_storage import STORAGE_ERRORS, MediaStorage, is_s3, media_work
from ..repositories.clip_repository import ClipRepository
from ..repositories.task_repository import TaskRepository
from ..repositories.youtube_publisher_repository import (
    CANCELLABLE_ITEM_STATUSES,
    PAUSABLE_ITEM_STATUSES,
    RESUMABLE_ITEM_STATUSES,
    RETRYABLE_ITEM_STATUSES,
    YouTubePublisherRepository,
)
from ..social.base import OUTCOME_UNKNOWN_MESSAGE, SocialProviderError, redact
from ..social.token_crypto import (
    YT_TOKEN_KEY_VERSION,
    TokenEncryptionConfigError,
    decrypt_youtube_token,
    encrypt_youtube_token,
)
from ..social.youtube import (
    FALLBACK_YOUTUBE_CATEGORIES,
    SUBTITLE_MAX_BYTES,
    VIDEOS_PER_REQUEST,
    YouTubeProvider,
    build_srt_from_transcript,
    validate_bcp47_language,
    validate_youtube_metadata,
)
from ..utils.async_helpers import run_in_thread
from ..workers.job_queue import DuplicateJobError, JobQueue
from .youtube_batch_scheduler import (
    ChannelScheduleConfig,
    DEFAULT_TIMEZONE,
    compute_schedule_slots,
    parse_hhmm,
    parse_schedule_datetime,
    parse_timezone,
)

logger = logging.getLogger(__name__)

UPLOAD_JOB_NAME = "upload_youtube_publication_item"
UPLOAD_JOB_TIMEOUT_SECONDS = 3600
MAX_UPLOAD_ATTEMPTS = 5
CATEGORY_CACHE_HOURS = 24
STALE_UPLOADING_SECONDS = 2 * UPLOAD_JOB_TIMEOUT_SECONDS
OAUTH_STATE_TTL_SECONDS = 600


class YouTubePublishingError(Exception):
    """User-facing YouTube publishing error with HTTP status code."""

    def __init__(self, message: str, *, status_code: int = 400):
        super().__init__(redact(message))
        self.status_code = status_code


def _team_kw(team_id: Optional[str]) -> Dict[str, Any]:
    return {"team_id": team_id} if team_id else {}


def _parse_dt(value: Any) -> Optional[datetime]:
    if value is None:
        return None
    if isinstance(value, datetime):
        return value if value.tzinfo else value.replace(tzinfo=timezone.utc)
    try:
        raw = str(value).strip()
        if raw.endswith("Z"):
            raw = raw[:-1] + "+00:00"
        parsed = datetime.fromisoformat(raw)
        return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)
    except ValueError:
        return None


def _default_clip_title(clip: Dict[str, Any]) -> str:
    candidate = (clip.get("hook_title") or clip.get("filename") or "").strip()
    if candidate.lower().endswith(".mp4"):
        candidate = candidate[:-4]
    if not candidate:
        candidate = f"Clip {clip.get('clip_order') or 1}"
    return candidate[:100]


def _default_clip_description(clip: Dict[str, Any]) -> str:
    text = (clip.get("text") or "").strip()
    if "#Shorts" not in text:
        return f"{text}\n\n#Shorts".strip() if text else "#Shorts"
    return text[:5000]


def _default_upload_title(source_title: Optional[str], upload_url: str) -> str:
    candidate = (source_title or upload_url.rsplit("/", 1)[-1] or "Uploaded Video").strip()
    for ext in (".mp4", ".mov", ".mkv", ".webm", ".m4v", ".avi"):
        if candidate.lower().endswith(ext):
            candidate = candidate[: -len(ext)]
            break
    return (candidate or "Uploaded Video")[:100]


def _normalize_subtitle_content(raw: Any) -> Optional[str]:
    if raw is None:
        return None
    text = str(raw).strip()
    if not text:
        return None
    if len(text.encode("utf-8")) > SUBTITLE_MAX_BYTES:
        raise YouTubePublishingError("Subtitle file exceeds the 2 MB limit.")
    return text + "\n"


class YouTubePublisherService:
    """Orchestrates YouTube OAuth, multi-channel settings, batch scheduling, and uploads."""

    def __init__(
        self,
        db: AsyncSession,
        config: Optional[Config] = None,
        queue_adapter=None,
        provider: Optional[YouTubeProvider] = None,
    ):
        self.db = db
        self.config = config or get_config()
        self.queue_adapter = queue_adapter or JobQueue
        self.repo = YouTubePublisherRepository
        self.clip_repo = ClipRepository
        self.task_repo = TaskRepository
        self.storage = MediaStorage(self.config)
        self._provider = provider or YouTubeProvider(self.config)

    # ------------------------------------------------------------------
    # Configuration & OAuth
    # ------------------------------------------------------------------
    def _ensure_oauth_configured(self) -> None:
        if not self._provider.is_configured:
            raise YouTubePublishingError(
                "YouTube OAuth is not configured on the server. Set YOUTUBE_GOOGLE_CLIENT_ID and YOUTUBE_GOOGLE_CLIENT_SECRET.",
                status_code=503,
            )
        if not self.config.youtube_oauth_redirect_uri:
            raise YouTubePublishingError(
                "YOUTUBE_OAUTH_REDIRECT_URI is not configured on the server.",
                status_code=503,
            )
        if not self.config.youtube_token_encryption_key:
            raise YouTubePublishingError(
                "YOUTUBE_TOKEN_ENCRYPTION_KEY must be configured before connecting YouTube channels.",
                status_code=503,
            )

    def get_integration_status(self) -> Dict[str, Any]:
        return {
            "oauth_configured": bool(
                self._provider.is_configured and self.config.youtube_oauth_redirect_uri
            ),
            "encryption_configured": bool(self.config.youtube_token_encryption_key),
            "redirect_uri": self.config.youtube_oauth_redirect_uri,
            "default_region": self.config.youtube_default_region,
            "default_timezone": DEFAULT_TIMEZONE,
            "daily_upload_quota": self.config.youtube_upload_daily_quota,
            "upload_concurrency": self.config.youtube_upload_concurrency,
        }

    async def start_oauth(
        self,
        user_id: str,
        *,
        team_id: Optional[str] = None,
        return_to: Optional[str] = None,
        mode: str = "connect",
        target_account_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        self._ensure_oauth_configured()
        normalized_mode = "reconnect" if mode == "reconnect" else "connect"
        if normalized_mode == "reconnect" and target_account_id:
            existing = await self.repo.get_channel(
                self.db, user_id, target_account_id, team_id=team_id
            )
            if not existing or existing.get("revoked_at"):
                raise YouTubePublishingError("YouTube channel not found.", status_code=404)

        safe_return = (
            return_to
            if return_to and return_to.startswith("/") and not return_to.startswith("//")
            else "/publishing"
        )
        state = secrets.token_urlsafe(32)
        code_verifier = secrets.token_urlsafe(64)[:128]
        digest = hashlib.sha256(code_verifier.encode("ascii")).digest()
        code_challenge = base64.urlsafe_b64encode(digest).decode("ascii").rstrip("=")
        redirect_uri = str(self.config.youtube_oauth_redirect_uri)

        await self.repo.create_oauth_state(
            self.db,
            state=state,
            user_id=user_id,
            code_verifier=code_verifier,
            redirect_uri=redirect_uri,
            return_to=safe_return,
            mode=normalized_mode,
            target_account_id=target_account_id,
            ttl_seconds=OAUTH_STATE_TTL_SECONDS,
            team_id=team_id,
        )
        authorize_url = self._provider.build_authorize_url(
            state=state,
            redirect_uri=redirect_uri,
            code_challenge=code_challenge,
            select_account=True,
        )
        return {
            "authorize_url": authorize_url,
            "state": state,
            "redirect_uri": redirect_uri,
        }

    async def handle_oauth_callback(
        self,
        *,
        code: Optional[str],
        state: Optional[str],
        error: Optional[str] = None,
        error_description: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Validate OAuth callback, exchange code, verify channel identity, and persist encrypted tokens."""
        self._ensure_oauth_configured()
        default_return = "/publishing?tab=channels"

        if error:
            detail = (error_description or error or "Google authorization was cancelled.").strip()
            return {
                "ok": False,
                "return_to": default_return,
                "error": detail,
            }

        if not code or not state:
            return {
                "ok": False,
                "return_to": default_return,
                "error": "Missing authorization code or state parameter.",
            }

        state_row = await self.repo.consume_oauth_state(self.db, state)
        if not state_row:
            return {
                "ok": False,
                "return_to": default_return,
                "error": "This YouTube sign-in link has expired or was already used. Start connecting again.",
            }

        return_to = state_row.get("return_to") or default_return
        user_id = state_row["user_id"]
        team_id = state_row.get("team_id")
        target_account_id = state_row.get("target_account_id")

        try:
            tokens = await run_in_thread(
                self._provider.exchange_code,
                code=code,
                redirect_uri=state_row["redirect_uri"],
                code_verifier=state_row.get("code_verifier"),
            )
            channels = await run_in_thread(
                self._provider.fetch_channels, tokens.access_token
            )
        except SocialProviderError as exc:
            return {"ok": False, "return_to": return_to, "error": str(exc)}

        try:
            access_enc = encrypt_youtube_token(tokens.access_token, self.config)
            refresh_enc = (
                encrypt_youtube_token(tokens.refresh_token, self.config)
                if tokens.refresh_token
                else None
            )
        except TokenEncryptionConfigError as exc:
            return {"ok": False, "return_to": return_to, "error": str(exc)}

        # Reconnecting a specific channel: verify the authorized grant actually owns that channel ID.
        if state_row.get("mode") == "reconnect" and target_account_id:
            target = await self.repo.get_channel(
                self.db, user_id, target_account_id, team_id=team_id
            )
            if not target:
                return {
                    "ok": False,
                    "return_to": return_to,
                    "error": "Target channel connection no longer exists.",
                }
            matched = next(
                (c for c in channels if c["channel_id"] == target["channel_id"]), None
            )
            if not matched:
                return {
                    "ok": False,
                    "return_to": return_to,
                    "error": (
                        f"Google authorized a different channel than '{target['channel_title']}' "
                        f"({target['channel_id']}). Sign in with the Google/Brand Account that owns that channel, "
                        "or connect this new channel separately."
                    ),
                }
            saved = await self.repo.upsert_youtube_channel(
                self.db,
                user_id=user_id,
                team_id=team_id,
                channel_id=matched["channel_id"],
                channel_title=matched["title"],
                custom_url=matched.get("custom_url"),
                thumbnail_url=matched.get("thumbnail_url"),
                account_label=None,
                access_token_encrypted=access_enc,
                refresh_token_encrypted=refresh_enc,
                token_expires_at=tokens.expires_at,
                scopes=tokens.scopes,
                token_key_version=YT_TOKEN_KEY_VERSION,
                default_region_code=self.config.youtube_default_region,
                default_timezone=DEFAULT_TIMEZONE,
            )
            return {
                "ok": True,
                "return_to": return_to,
                "channel": saved,
            }

        # Multiple channels returned under one OAuth grant -> let user pick from verified list only.
        if len(channels) > 1:
            selection_id = await self.repo.create_pending_selection(
                self.db,
                user_id=user_id,
                team_id=team_id,
                access_token_encrypted=access_enc,
                refresh_token_encrypted=refresh_enc,
                token_expires_at=tokens.expires_at,
                scopes=tokens.scopes,
                token_key_version=YT_TOKEN_KEY_VERSION,
                channels=channels,
                return_to=return_to,
            )
            return {
                "ok": True,
                "return_to": return_to,
                "pending_selection_id": selection_id,
                "channels": channels,
            }

        channel = channels[0]
        saved = await self.repo.upsert_youtube_channel(
            self.db,
            user_id=user_id,
            team_id=team_id,
            channel_id=channel["channel_id"],
            channel_title=channel["title"],
            custom_url=channel.get("custom_url"),
            thumbnail_url=channel.get("thumbnail_url"),
            account_label=None,
            access_token_encrypted=access_enc,
            refresh_token_encrypted=refresh_enc,
            token_expires_at=tokens.expires_at,
            scopes=tokens.scopes,
            token_key_version=YT_TOKEN_KEY_VERSION,
            default_region_code=self.config.youtube_default_region,
            default_timezone=DEFAULT_TIMEZONE,
        )
        logger.info(
            "Connected YouTube channel %s (%s) for user=%s team=%s",
            saved["id"],
            saved["channel_id"],
            user_id,
            team_id,
        )
        return {"ok": True, "return_to": return_to, "channel": saved}

    async def get_pending_selection(
        self, user_id: str, selection_id: str, *, team_id: Optional[str] = None
    ) -> Dict[str, Any]:
        row = await self.repo.get_pending_selection(
            self.db, selection_id, user_id, team_id=team_id
        )
        if not row:
            raise YouTubePublishingError(
                "Pending channel selection has expired. Connect the channel again.",
                status_code=404,
            )
        return {
            "id": row["id"],
            "channels": row["channels"],
            "return_to": row.get("return_to") or "/publishing",
        }

    async def complete_pending_selection(
        self,
        user_id: str,
        selection_id: str,
        channel_ids: List[str],
        *,
        team_id: Optional[str] = None,
    ) -> List[Dict[str, Any]]:
        row = await self.repo.get_pending_selection(
            self.db, selection_id, user_id, team_id=team_id
        )
        if not row:
            raise YouTubePublishingError(
                "Pending channel selection has expired. Connect the channel again.",
                status_code=404,
            )
        verified_by_id = {c["channel_id"]: c for c in row["channels"] if c.get("channel_id")}
        requested = [cid for cid in dict.fromkeys(channel_ids) if cid]
        if not requested:
            raise YouTubePublishingError("Select at least one verified YouTube channel.")
        unknown = [cid for cid in requested if cid not in verified_by_id]
        if unknown:
            raise YouTubePublishingError(
                "One or more selected channels are not authorized by this OAuth grant."
            )

        connected: List[Dict[str, Any]] = []
        for cid in requested:
            ch = verified_by_id[cid]
            saved = await self.repo.upsert_youtube_channel(
                self.db,
                user_id=user_id,
                team_id=team_id,
                channel_id=ch["channel_id"],
                channel_title=ch["title"],
                custom_url=ch.get("custom_url"),
                thumbnail_url=ch.get("thumbnail_url"),
                account_label=None,
                access_token_encrypted=row["access_token_encrypted"],
                refresh_token_encrypted=row.get("refresh_token_encrypted"),
                token_expires_at=row.get("token_expires_at"),
                scopes=row.get("scopes"),
                token_key_version=row.get("token_key_version") or YT_TOKEN_KEY_VERSION,
                default_region_code=self.config.youtube_default_region,
                default_timezone=DEFAULT_TIMEZONE,
            )
            connected.append(saved)
        await self.repo.delete_pending_selection(self.db, selection_id)
        return connected

    # ------------------------------------------------------------------
    # Channel management & verification
    # ------------------------------------------------------------------
    async def list_channels(
        self, user_id: str, *, team_id: Optional[str] = None
    ) -> List[Dict[str, Any]]:
        return await self.repo.list_channels(self.db, user_id, team_id=team_id)

    async def _get_valid_access_token(self, channel_with_tokens: Dict[str, Any]) -> str:
        access_enc = channel_with_tokens.get("access_token_encrypted") or ""
        refresh_enc = channel_with_tokens.get("refresh_token_encrypted")
        access_token = (
            decrypt_youtube_token(access_enc, self.config) if access_enc else ""
        )
        refresh_token = (
            decrypt_youtube_token(refresh_enc, self.config) if refresh_enc else None
        )
        expires_at = _parse_dt(channel_with_tokens.get("token_expires_at"))

        needs_refresh = bool(
            refresh_token
            and (
                not access_token
                or (expires_at and expires_at - datetime.now(timezone.utc) < timedelta(minutes=5))
            )
        )
        if not needs_refresh:
            if not access_token:
                raise SocialProviderError(
                    "Stored credentials are missing; reconnect this YouTube channel.",
                    reauth=True,
                )
            return access_token

        try:
            tokens = await run_in_thread(self._provider.refresh_tokens, refresh_token)
        except SocialProviderError as exc:
            if exc.reauth or exc.revoked:
                await self.repo.set_channel_status(
                    self.db,
                    channel_with_tokens["id"],
                    "reauth_required",
                    str(exc),
                )
            raise

        new_access_enc = encrypt_youtube_token(tokens.access_token, self.config)
        new_refresh_enc = (
            encrypt_youtube_token(tokens.refresh_token, self.config)
            if tokens.refresh_token
            else None
        )
        stored = await self.repo.update_channel_tokens(
            self.db,
            channel_with_tokens["id"],
            access_token_encrypted=new_access_enc,
            refresh_token_encrypted=new_refresh_enc,
            token_expires_at=tokens.expires_at,
            token_key_version=YT_TOKEN_KEY_VERSION,
        )
        if not stored:
            raise SocialProviderError(
                "This YouTube channel was disconnected before publishing.",
                reauth=True,
            )
        return tokens.access_token

    async def verify_channel(
        self, user_id: str, account_id: str, *, team_id: Optional[str] = None
    ) -> Dict[str, Any]:
        channel = await self.repo.get_channel(
            self.db, user_id, account_id, team_id=team_id
        )
        if not channel or channel.get("revoked_at"):
            raise YouTubePublishingError("YouTube channel not found.", status_code=404)
        channel_with_tokens = await self.repo.get_channel_with_tokens(self.db, account_id)
        assert channel_with_tokens is not None

        try:
            access_token = await self._get_valid_access_token(channel_with_tokens)
            authorized_channels = await run_in_thread(
                self._provider.fetch_channels, access_token
            )
        except SocialProviderError as exc:
            if exc.reauth or exc.revoked:
                await self.repo.set_channel_status(
                    self.db, account_id, "reauth_required", str(exc)
                )
            raise YouTubePublishingError(str(exc), status_code=400) from exc

        matched = next(
            (c for c in authorized_channels if c["channel_id"] == channel["channel_id"]),
            None,
        )
        if not matched:
            msg = (
                f"Authorized credentials do not match saved channel {channel['channel_id']}. "
                "Reconnect this channel with the owning Google/Brand Account."
            )
            await self.repo.set_channel_status(self.db, account_id, "reauth_required", msg)
            raise YouTubePublishingError(msg, status_code=409)

        await self.repo.mark_channel_verified(
            self.db,
            account_id,
            channel_title=matched["title"],
            custom_url=matched.get("custom_url"),
            thumbnail_url=matched.get("thumbnail_url"),
        )
        updated = await self.repo.get_channel(
            self.db, user_id, account_id, team_id=team_id
        )
        assert updated is not None
        return updated

    async def update_channel_preferences(
        self,
        user_id: str,
        account_id: str,
        payload: Dict[str, Any],
        *,
        team_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        kwargs: Dict[str, Any] = {"team_id": team_id}
        if "account_label" in payload:
            raw_label = payload.get("account_label")
            kwargs["update_account_label"] = True
            kwargs["account_label"] = (str(raw_label).strip()[:255] or None) if raw_label else None
        if "default_category_id" in payload or "default_category_name" in payload:
            kwargs["update_category"] = True
            cat_id = payload.get("default_category_id")
            cat_name = payload.get("default_category_name")
            kwargs["default_category_id"] = str(cat_id).strip()[:32] if cat_id else None
            kwargs["default_category_name"] = str(cat_name).strip()[:120] if cat_name else None
        if "default_region_code" in payload and payload["default_region_code"]:
            kwargs["default_region_code"] = str(payload["default_region_code"]).strip().upper()[:8]
        if "default_privacy_status" in payload and payload["default_privacy_status"]:
            privacy = str(payload["default_privacy_status"]).strip().lower()
            if privacy not in {"private", "unlisted", "public"}:
                raise YouTubePublishingError("default_privacy_status must be private, unlisted, or public.")
            kwargs["default_privacy_status"] = privacy
        if "default_timezone" in payload and payload["default_timezone"]:
            tz = parse_timezone(str(payload["default_timezone"]))
            kwargs["default_timezone"] = tz.key
        if "default_scheduling_mode" in payload and payload["default_scheduling_mode"]:
            mode = str(payload["default_scheduling_mode"]).strip().lower()
            if mode not in {"daily_window", "continuous"}:
                raise YouTubePublishingError("default_scheduling_mode must be daily_window or continuous.")
            kwargs["default_scheduling_mode"] = mode
        if "default_interval_minutes" in payload and payload["default_interval_minutes"] is not None:
            interval = int(payload["default_interval_minutes"])
            if interval < 1 or interval > 10080:
                raise YouTubePublishingError("default_interval_minutes must be between 1 and 10080.")
            kwargs["default_interval_minutes"] = interval
        if "default_window_start" in payload and payload["default_window_start"]:
            t_start = parse_hhmm(str(payload["default_window_start"]), "default_window_start")
            kwargs["default_window_start"] = t_start.strftime("%H:%M")
        if "default_window_end" in payload and payload["default_window_end"]:
            t_end = parse_hhmm(str(payload["default_window_end"]), "default_window_end")
            kwargs["default_window_end"] = t_end.strftime("%H:%M")
        if "default_max_uploads_per_day" in payload:
            kwargs["update_max_uploads"] = True
            val = payload["default_max_uploads_per_day"]
            if val is None or val == "":
                kwargs["default_max_uploads_per_day"] = None
            else:
                parsed_max = int(val)
                if parsed_max < 1:
                    raise YouTubePublishingError("default_max_uploads_per_day must be at least 1.")
                kwargs["default_max_uploads_per_day"] = parsed_max
        if "notify_subscribers" in payload and payload["notify_subscribers"] is not None:
            kwargs["notify_subscribers"] = bool(payload["notify_subscribers"])
        if "default_language" in payload:
            kwargs["update_default_language"] = True
            try:
                kwargs["default_language"] = validate_bcp47_language(payload.get("default_language"))
            except ValueError as exc:
                raise YouTubePublishingError(str(exc)) from exc
        if "default_subtitles_enabled" in payload and payload["default_subtitles_enabled"] is not None:
            kwargs["default_subtitles_enabled"] = bool(payload["default_subtitles_enabled"])

        updated = await self.repo.update_channel_preferences(
            self.db, user_id, account_id, **kwargs
        )
        if not updated:
            raise YouTubePublishingError("YouTube channel not found.", status_code=404)
        return updated

    async def disconnect_channel(
        self, user_id: str, account_id: str, *, team_id: Optional[str] = None
    ) -> bool:
        with_tokens = await self.repo.get_channel_with_tokens(self.db, account_id)
        removed = await self.repo.revoke_channel(
            self.db, user_id, account_id, team_id=team_id
        )
        if not removed:
            return False
        if with_tokens:
            try:
                access_tok = (
                    decrypt_youtube_token(with_tokens["access_token_encrypted"], self.config)
                    if with_tokens.get("access_token_encrypted")
                    else None
                )
                refresh_tok = (
                    decrypt_youtube_token(with_tokens["refresh_token_encrypted"], self.config)
                    if with_tokens.get("refresh_token_encrypted")
                    else None
                )
                if access_tok or refresh_tok:
                    await run_in_thread(self._provider.revoke_tokens, access_tok, refresh_tok)
            except Exception as exc:  # noqa: BLE001 - best-effort provider revocation
                logger.warning(
                    "Best-effort Google token revocation failed for channel %s: %s",
                    account_id,
                    redact(exc),
                )
        return True

    # ------------------------------------------------------------------
    # Video categories
    # ------------------------------------------------------------------
    async def list_categories(
        self,
        user_id: str,
        *,
        region_code: Optional[str] = None,
        refresh: bool = False,
        team_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        region = (region_code or self.config.youtube_default_region or "IN").strip().upper()
        cached = await self.repo.get_cached_categories(
            self.db, region, max_age_hours=CATEGORY_CACHE_HOURS
        )
        if cached and not cached["stale"] and not refresh and cached["categories"]:
            return {**cached, "source": "cache"}

        access_token: Optional[str] = None
        channels = await self.repo.list_channels(self.db, user_id, team_id=team_id)
        for ch in channels:
            if ch.get("status") == "active":
                with_tok = await self.repo.get_channel_with_tokens(self.db, ch["id"])
                if with_tok:
                    try:
                        access_token = await self._get_valid_access_token(with_tok)
                        break
                    except Exception:  # noqa: BLE001
                        continue

        api_key = self.config.resolve_youtube_data_api_key()
        if not access_token and not api_key:
            if cached and cached["categories"]:
                return {**cached, "source": "stale_cache"}
            return {
                "region_code": region,
                "categories": [{**c, "region_code": region} for c in FALLBACK_YOUTUBE_CATEGORIES],
                "source": "standard",
            }

        try:
            categories = await run_in_thread(
                self._provider.fetch_video_categories,
                access_token=access_token,
                api_key=api_key,
                region_code=region,
            )
        except SocialProviderError as exc:
            if cached and cached["categories"]:
                return {**cached, "source": "stale_cache", "warning": str(exc)}
            if not access_token and not refresh:
                return {
                    "region_code": region,
                    "categories": [{**c, "region_code": region} for c in FALLBACK_YOUTUBE_CATEGORIES],
                    "source": "standard",
                }
            raise YouTubePublishingError(str(exc), status_code=502) from exc

        saved = await self.repo.save_cached_categories(self.db, region, categories)
        return {**saved, "source": "youtube_api"}

    # ------------------------------------------------------------------
    # Ready clips, quota & batch scheduling
    # ------------------------------------------------------------------
    async def list_ready_clips(
        self,
        user_id: str,
        *,
        team_id: Optional[str] = None,
        task_id: Optional[str] = None,
        limit: int = 120,
    ) -> List[Dict[str, Any]]:
        return await self.repo.list_ready_clips(
            self.db, user_id, team_id=team_id, task_id=task_id, limit=limit
        )

    async def get_quota_status(self) -> Dict[str, Any]:
        return await self.repo.get_daily_quota(
            self.db, daily_upload_limit=self.config.youtube_upload_daily_quota
        )

    async def get_uploaded_analytics(
        self,
        user_id: str,
        *,
        team_id: Optional[str] = None,
        limit: int = 50,
        days: int = 30,
    ) -> Dict[str, Any]:
        """Fetch live YouTube statistics, Analytics API watch-time, and category breakdowns."""
        items = await self.repo.list_items(
            self.db, user_id, team_id=team_id, statuses=["published"], limit=max(1, min(limit, 100))
        )
        published = [i for i in items if i.get("status") == "published" and i.get("youtube_video_id")]

        by_account: Dict[str, List[str]] = {}
        for item in published:
            acc = str(item.get("social_account_id") or "")
            if acc:
                by_account.setdefault(acc, []).append(str(item["youtube_video_id"]))

        live_stats: Dict[str, Dict[str, Any]] = {}
        checked_accounts: set[str] = set()
        daily_map: Dict[str, Dict[str, Any]] = {}
        analytics_available = False
        total_watch_minutes = 0.0
        total_subs = 0

        # Check all connected active channels for Analytics API daily report as well
        channels = await self.repo.list_channels(self.db, user_id, team_id=team_id)
        for ch_summary in channels:
            acc_id = str(ch_summary["id"])
            ch = await self.repo.get_channel_with_tokens(self.db, acc_id)
            if not ch:
                continue
            try:
                token = await self._get_valid_access_token(ch)
                vids = by_account.get(acc_id, [])
                if vids:
                    fetched = await run_in_thread(self._provider.fetch_video_statistics, token, vids)
                    live_stats.update(fetched)
                    checked_accounts.add(acc_id)
                report = await run_in_thread(
                    self._provider.fetch_youtube_analytics_report, token, days=days
                )
                if report.get("available"):
                    analytics_available = True
                    for row in report.get("rows") or []:
                        d = row["date"]
                        cur = daily_map.setdefault(
                            d, {"date": d, "views": 0, "watch_minutes": 0.0, "likes": 0, "comments": 0}
                        )
                        cur["views"] += int(row["views"])
                        cur["watch_minutes"] += float(row["watch_minutes"])
                        cur["likes"] += int(row["likes"])
                        cur["comments"] += int(row["comments"])
                        total_watch_minutes += float(row["watch_minutes"])
                        total_subs += int(row.get("subscribers_gained") or 0)
            except Exception:
                continue

        videos: List[Dict[str, Any]] = []
        cat_stats: Dict[str, Dict[str, Any]] = {}
        total_views = 0
        total_likes = 0
        total_comments = 0
        for item in published:
            vid = str(item["youtube_video_id"])
            acc_id = str(item.get("social_account_id") or "")
            st = live_stats.get(vid, {})
            deleted_on_youtube = acc_id in checked_accounts and vid not in live_stats
            views = int(st.get("views") or 0)
            likes = int(st.get("likes") or 0)
            comments = int(st.get("comments") or 0)
            eng_rate = round(((likes + comments) / views * 100.0), 2) if views > 0 else 0.0
            total_views += views
            total_likes += likes
            total_comments += comments

            cat_name = item.get("category_name") or "Uncategorized"
            cat_bucket = cat_stats.setdefault(
                cat_name,
                {"category": cat_name, "videos": 0, "views": 0, "likes": 0, "comments": 0},
            )
            cat_bucket["videos"] += 1
            cat_bucket["views"] += views
            cat_bucket["likes"] += likes
            cat_bucket["comments"] += comments

            videos.append({
                "id": item["id"],
                "youtube_video_id": vid,
                "youtube_video_url": item.get("youtube_video_url") or f"https://www.youtube.com/watch?v={vid}",
                "title": st.get("title") or item.get("title"),
                "description": st.get("description") if st.get("description") is not None else item.get("description"),
                "channel_title": (item.get("channel") or {}).get("title"),
                "published_at": item.get("published_at"),
                "language": item.get("language"),
                "category_name": cat_name,
                "views": views,
                "likes": likes,
                "comments": comments,
                "engagement_rate": eng_rate,
                "deleted_on_youtube": deleted_on_youtube,
            })

        by_category = []
        for cat in cat_stats.values():
            v_cnt = max(1, cat["videos"])
            v_views = cat["views"]
            by_category.append({
                **cat,
                "avg_views": round(v_views / v_cnt),
                "engagement_rate": round(((cat["likes"] + cat["comments"]) / v_views * 100.0), 2) if v_views > 0 else 0.0,
            })
        by_category.sort(key=lambda c: (c["views"], c["engagement_rate"]), reverse=True)
        daily = sorted(daily_map.values(), key=lambda r: r["date"])

        return {
            "videos": videos,
            "by_category": by_category,
            "daily": daily,
            "analytics_api_available": analytics_available,
            "totals": {
                "videos": len(videos),
                "views": total_views,
                "likes": total_likes,
                "comments": total_comments,
                "watch_minutes": round(total_watch_minutes, 1),
                "subscribers_gained": total_subs,
                "engagement_rate": round(((total_likes + total_comments) / total_views * 100.0), 2) if total_views > 0 else 0.0,
                "winning_category": by_category[0]["category"] if by_category else None,
            },
        }

    async def discover_trending_videos(
        self,
        user_id: str,
        *,
        team_id: Optional[str] = None,
        region_code: str = "IN",
        category_id: Optional[str] = None,
        query: Optional[str] = None,
        limit: int = 12,
    ) -> Dict[str, Any]:
        """Find high-performing trending YouTube videos by category or query."""
        token: Optional[str] = None
        channels = await self.repo.list_channels(self.db, user_id, team_id=team_id)
        for ch_summary in channels:
            ch = await self.repo.get_channel_with_tokens(self.db, ch_summary["id"])
            if ch:
                try:
                    token = await self._get_valid_access_token(ch)
                    break
                except Exception:
                    continue
        api_key = getattr(self.config, "youtube_data_api_key", None)
        if not token and not api_key:
            return {"videos": [], "configured": False}
        videos = await run_in_thread(
            self._provider.fetch_trending_videos,
            access_token=token,
            api_key=api_key,
            region_code=region_code,
            category_id=category_id,
            query=query,
            max_results=limit,
        )
        return {"videos": videos, "configured": True}

    async def _build_batch_plan(
        self,
        user_id: str,
        payload: Dict[str, Any],
        *,
        team_id: Optional[str] = None,
        now: Optional[datetime] = None,
    ) -> Dict[str, Any]:
        ref_now = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)
        batch_tz_name = parse_timezone(payload.get("timezone") or DEFAULT_TIMEZONE).key
        batch_name = (str(payload.get("name") or "").strip()[:255]) or None

        raw_assignments = payload.get("assignments")
        if not isinstance(raw_assignments, list) or not raw_assignments:
            # Also support shorthand clip_ids x social_account_ids
            clip_ids = payload.get("clip_ids") or []
            account_ids = payload.get("social_account_ids") or []
            if isinstance(clip_ids, list) and isinstance(account_ids, list) and clip_ids and account_ids:
                raw_assignments = [
                    {"clip_id": cid, "social_account_id": aid}
                    for aid in account_ids
                    for cid in clip_ids
                ]
            else:
                raise YouTubePublishingError(
                    "Select at least one clip and one destination YouTube channel."
                )

        channels_list = await self.repo.list_channels(self.db, user_id, team_id=team_id)
        channels_by_id = {c["id"]: c for c in channels_list}

        ready_clips = await self.repo.list_ready_clips(self.db, user_id, team_id=team_id, limit=300)
        clips_by_id = {c["id"]: c for c in ready_clips}

        channel_configs_in = payload.get("channel_configs") or {}
        if not isinstance(channel_configs_in, dict):
            raise YouTubePublishingError("channel_configs must be an object keyed by channel ID.")

        # Group assignments by destination channel so each channel gets its own independent schedule.
        grouped: Dict[str, List[Dict[str, Any]]] = {}
        seen_pairs: set[tuple[str, str]] = set()
        resolved_uploads: Dict[str, Dict[str, Any]] = {}
        for entry in raw_assignments:
            if not isinstance(entry, dict):
                raise YouTubePublishingError("Each assignment must be an object.")
            clip_id = str(entry.get("clip_id") or "").strip()
            upload_url = str(entry.get("upload_url") or "").strip()
            account_id = str(entry.get("social_account_id") or "").strip()
            if (not clip_id and not upload_url) or not account_id:
                raise YouTubePublishingError(
                    "Each assignment requires social_account_id and either clip_id or upload_url."
                )
            source_key = f"clip:{clip_id}" if clip_id else f"upload:{upload_url}"
            pair = (source_key, account_id)
            if pair in seen_pairs:
                raise YouTubePublishingError(
                    "Duplicate video-channel pair in the same batch. Each video can only be queued once per channel in a batch."
                )
            seen_pairs.add(pair)

            if clip_id:
                clip = clips_by_id.get(clip_id)
                if not clip:
                    raise YouTubePublishingError(
                        f"Clip '{clip_id}' was not found or is not ready for publishing.",
                        status_code=404,
                    )
            else:
                if not upload_url.startswith("upload://"):
                    raise YouTubePublishingError("upload_url must be a valid uploaded video reference.")
                if upload_url not in resolved_uploads:
                    if upload_url.startswith("upload://s3/"):
                        try:
                            await run_in_thread(self.storage.validate_source, upload_url, user_id)
                        except Exception as exc:  # noqa: BLE001
                            raise YouTubePublishingError(
                                "Uploaded video could not be verified for this account.",
                                status_code=403,
                            ) from exc
                    elif await foreign_upload(self.db, upload_url, user_id):
                        raise YouTubePublishingError(
                            "Uploaded video belongs to another account.",
                            status_code=403,
                        )
                    src_title = str(entry.get("source_title") or "").strip()[:255] or None
                    resolved_uploads[upload_url] = {
                        "id": None,
                        "task_id": None,
                        "filename": src_title or upload_url.rsplit("/", 1)[-1],
                        "file_path": upload_url,
                        "duration": float(entry.get("duration") or 0.0),
                        "text": "",
                        "hook_title": None,
                        "source_title": src_title,
                        "youtube_category_id": None,
                        "youtube_category_name": None,
                        "youtube_language": None,
                    }
            channel = channels_by_id.get(account_id)
            if not channel or channel.get("revoked_at"):
                raise YouTubePublishingError(
                    f"YouTube channel '{account_id}' was not found.",
                    status_code=404,
                )
            if channel.get("status") != "active":
                raise YouTubePublishingError(
                    f"Channel '{channel['channel_title']}' needs reconnection before scheduling."
                )
            grouped.setdefault(account_id, []).append(entry)

        planned_items: List[Dict[str, Any]] = []
        resolved_channel_configs: Dict[str, Any] = {}

        for account_id, entries in grouped.items():
            channel = channels_by_id[account_id]
            prefs = channel["preferences"]
            cfg_in = channel_configs_in.get(account_id) or {}

            tz_name = parse_timezone(
                cfg_in.get("timezone") or prefs.get("default_timezone") or batch_tz_name
            ).key
            publish_mode = str(cfg_in.get("publish_mode") or "scheduled").strip().lower()
            if publish_mode not in {"scheduled", "immediate"}:
                raise YouTubePublishingError("publish_mode must be 'scheduled' or 'immediate'.")

            ch_cat_id = (
                cfg_in.get("category_id")
                if "category_id" in cfg_in
                else prefs.get("default_category_id")
            )
            ch_cat_name = (
                cfg_in.get("category_name")
                if "category_name" in cfg_in
                else prefs.get("default_category_name")
            )
            ch_privacy = str(
                cfg_in.get("privacy_status")
                or prefs.get("default_privacy_status")
                or "private"
            ).strip().lower()
            ch_notify = bool(
                cfg_in["notify_subscribers"]
                if "notify_subscribers" in cfg_in
                else prefs.get("notify_subscribers", True)
            )

            slots: List[tuple[Optional[datetime], Optional[datetime]]]
            if publish_mode == "scheduled":
                raw_start = cfg_in.get("start_at")
                start_utc = (
                    parse_schedule_datetime(raw_start, tz_name)
                    if raw_start
                    else (ref_now + timedelta(minutes=15))
                )
                sched_mode = str(
                    cfg_in.get("scheduling_mode")
                    or prefs.get("default_scheduling_mode")
                    or "daily_window"
                )
                interval_minutes = int(
                    cfg_in.get("interval_minutes")
                    or prefs.get("default_interval_minutes")
                    or 120
                )
                window_start = str(
                    cfg_in.get("window_start")
                    or prefs.get("default_window_start")
                    or "08:00"
                )
                window_end = str(
                    cfg_in.get("window_end")
                    or prefs.get("default_window_end")
                    or "22:00"
                )
                max_per_day = (
                    cfg_in["max_uploads_per_day"]
                    if "max_uploads_per_day" in cfg_in
                    else prefs.get("default_max_uploads_per_day")
                )
                if max_per_day == "":
                    max_per_day = None
                try:
                    computed = compute_schedule_slots(
                        len(entries),
                        ChannelScheduleConfig(
                            timezone=tz_name,
                            scheduling_mode=sched_mode,
                            start_at=start_utc,
                            interval_minutes=interval_minutes,
                            window_start=window_start,
                            window_end=window_end,
                            max_uploads_per_day=int(max_per_day) if max_per_day is not None else None,
                        ),
                        now=ref_now,
                    )
                except ValueError as exc:
                    raise YouTubePublishingError(
                        f"{channel['channel_title']}: {exc}"
                    ) from exc
                slots = computed
                # YouTube requires scheduled videos to be private until publishAt.
                effective_channel_privacy = "private"
                resolved_channel_configs[account_id] = {
                    "publish_mode": publish_mode,
                    "timezone": tz_name,
                    "scheduling_mode": sched_mode,
                    "start_at": start_utc.isoformat(),
                    "interval_minutes": interval_minutes,
                    "window_start": window_start,
                    "window_end": window_end,
                    "max_uploads_per_day": int(max_per_day) if max_per_day is not None else None,
                    "category_id": ch_cat_id,
                    "category_name": ch_cat_name,
                    "privacy_status": effective_channel_privacy,
                    "notify_subscribers": ch_notify,
                }
            else:
                slots = [(None, None) for _ in entries]
                effective_channel_privacy = ch_privacy
                resolved_channel_configs[account_id] = {
                    "publish_mode": publish_mode,
                    "timezone": tz_name,
                    "category_id": ch_cat_id,
                    "category_name": ch_cat_name,
                    "privacy_status": effective_channel_privacy,
                    "notify_subscribers": ch_notify,
                }

            for idx, entry in enumerate(entries):
                clip_id = str(entry.get("clip_id") or "").strip()
                upload_url = str(entry.get("upload_url") or "").strip()
                clip = clips_by_id[clip_id] if clip_id else resolved_uploads[upload_url]
                slot_utc, slot_local = slots[idx]
                item_publish_mode = str(entry.get("publish_mode") or publish_mode).strip().lower()
                if item_publish_mode not in {"scheduled", "immediate"}:
                    raise YouTubePublishingError("publish_mode must be 'scheduled' or 'immediate'.")
                if entry.get("scheduled_at"):
                    if item_publish_mode == "scheduled":
                        try:
                            slot_utc = parse_schedule_datetime(entry["scheduled_at"], tz_name)
                        except ValueError as exc:
                            raise YouTubePublishingError(str(exc)) from exc
                        slot_local = slot_utc.astimezone(parse_timezone(tz_name))
                elif item_publish_mode == "immediate":
                    slot_utc, slot_local = None, None

                item_cat_id = (
                    entry.get("category_id")
                    if "category_id" in entry and entry.get("category_id")
                    else (clip.get("youtube_category_id") or ch_cat_id)
                )
                item_cat_name = (
                    entry.get("category_name")
                    if "category_name" in entry and entry.get("category_name")
                    else (clip.get("youtube_category_name") or ch_cat_name)
                )
                item_language = (
                    entry.get("language")
                    if "language" in entry and entry.get("language")
                    else (
                        clip.get("youtube_language")
                        or cfg_in.get("language")
                        or prefs.get("default_language")
                    )
                )
                item_title = (
                    str(entry["title"]).strip()
                    if entry.get("title")
                    else (
                        _default_clip_title(clip)
                        if clip_id
                        else _default_upload_title(clip.get("source_title"), upload_url)
                    )
                )
                item_description = (
                    str(entry["description"])
                    if "description" in entry and entry["description"] is not None
                    else (
                        _default_clip_description(clip)
                        if clip_id
                        else ""
                    )
                )
                raw_tags = entry.get("tags")
                if isinstance(raw_tags, str):
                    item_tags = [t.strip() for t in raw_tags.split(",") if t.strip()]
                elif isinstance(raw_tags, list):
                    item_tags = [str(t).strip() for t in raw_tags if str(t).strip()]
                else:
                    item_tags = ["Shorts"] if clip_id else []

                item_privacy = (
                    "private"
                    if item_publish_mode == "scheduled"
                    else str(entry.get("privacy_status") or effective_channel_privacy).strip().lower()
                )
                item_notify = bool(
                    entry["notify_subscribers"]
                    if "notify_subscribers" in entry
                    else ch_notify
                )

                subtitle_content = _normalize_subtitle_content(entry.get("subtitle_content"))
                if not subtitle_content and entry.get("auto_subtitles") and clip.get("text"):
                    subtitle_content = build_srt_from_transcript(
                        clip["text"], float(clip.get("duration") or 15.0)
                    ) or None
                subtitle_lang_raw = entry.get("subtitle_language") or item_language or "en"
                try:
                    subtitle_language = (
                        validate_bcp47_language(subtitle_lang_raw) if subtitle_content else None
                    )
                except ValueError as exc:
                    raise YouTubePublishingError(str(exc)) from exc
                subtitle_name = (
                    (str(entry.get("subtitle_name") or "Subtitles").strip()[:100] or "Subtitles")
                    if subtitle_content
                    else None
                )

                try:
                    validated = validate_youtube_metadata(
                        title=item_title,
                        description=item_description,
                        tags=item_tags,
                        category_id=item_cat_id,
                        language=item_language,
                        privacy_status=item_privacy,
                        publish_at=slot_utc if item_publish_mode == "scheduled" else None,
                        now=ref_now,
                    )
                except ValueError as exc:
                    raise YouTubePublishingError(
                        f"{channel['channel_title']} · {item_title}: {exc}"
                    ) from exc

                item_id = str(uuid4())
                planned_items.append(
                    {
                        "id": item_id,
                        "task_id": clip["task_id"],
                        "clip_id": clip["id"],
                        "clip_filename": clip["filename"],
                        "clip_duration": clip["duration"],
                        "clip_hook_title": clip.get("hook_title"),
                        "source_title": clip.get("source_title") or clip.get("filename"),
                        "social_account_id": channel["id"],
                        "expected_channel_id": channel["channel_id"],
                        "channel_title": channel["channel_title"],
                        "channel_handle": channel.get("custom_url"),
                        "channel_avatar_url": channel.get("thumbnail_url"),
                        "idempotency_key": f"ytpub:{item_id}",
                        "status": "draft",
                        "category_id": validated["category_id"],
                        "category_name": item_cat_name,
                        "language": validated["language"],
                        "subtitle_content": subtitle_content,
                        "subtitle_language": subtitle_language,
                        "subtitle_name": subtitle_name,
                        "subtitle_status": "pending" if subtitle_content else None,
                        "title": validated["title"],
                        "description": validated["description"],
                        "tags": validated["tags"],
                        "privacy_status": validated["privacy_status"],
                        "notify_subscribers": item_notify,
                        "publish_mode": item_publish_mode,
                        "scheduled_at": slot_utc,
                        "scheduled_at_iso": slot_utc.isoformat() if slot_utc else None,
                        "scheduled_local_iso": slot_local.isoformat() if slot_local else None,
                        "scheduled_local_date": slot_local.strftime("%Y-%m-%d") if slot_local else None,
                        "scheduled_local_time": slot_local.strftime("%I:%M %p").lstrip("0") if slot_local else "Immediate",
                        "display_timezone": tz_name,
                        "slot_order": idx,
                        "source_file_path": clip["file_path"],
                    }
                )

        # Sort preview chronologically for easy scanning.
        planned_items.sort(
            key=lambda it: (
                it["scheduled_at"] or ref_now,
                it["channel_title"] or "",
                it["slot_order"],
            )
        )
        for global_idx, item in enumerate(planned_items):
            item["slot_order"] = global_idx

        quota = await self.get_quota_status()
        needed = len(planned_items)
        projected_total = quota["uploads_today"] + quota["pending_uploads"] + needed
        quota_warning = None
        if projected_total > quota["daily_upload_limit"]:
            quota_warning = (
                f"This batch adds {needed} individual YouTube uploads ({quota['uploads_today']} used today, "
                f"{quota['pending_uploads']} pending) against the project default limit of "
                f"{quota['daily_upload_limit']} uploads/day. Excess uploads may hit daily quota until reset."
            )

        return {
            "name": batch_name,
            "timezone": batch_tz_name,
            "channel_configs": resolved_channel_configs,
            "items": planned_items,
            "quota_estimate": {
                "uploads_requested": needed,
                "uploads_today": quota["uploads_today"],
                "pending_uploads": quota["pending_uploads"],
                "remaining_uploads": quota["remaining_uploads"],
                "daily_upload_limit": quota["daily_upload_limit"],
                "exceeds_daily_limit": projected_total > quota["daily_upload_limit"],
                "warning": quota_warning,
            },
        }

    async def preview_batch(
        self,
        user_id: str,
        payload: Dict[str, Any],
        *,
        team_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        plan = await self._build_batch_plan(user_id, payload, team_id=team_id)
        preview_items = [
            {
                k: v
                for k, v in item.items()
                if k not in {"scheduled_at", "source_file_path"}
            }
            for item in plan["items"]
        ]
        return {
            "name": plan["name"],
            "timezone": plan["timezone"],
            "total_items": len(preview_items),
            "channel_configs": plan["channel_configs"],
            "items": preview_items,
            "quota_estimate": plan["quota_estimate"],
        }

    async def create_batch(
        self,
        user_id: str,
        payload: Dict[str, Any],
        *,
        team_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        plan = await self._build_batch_plan(user_id, payload, team_id=team_id)
        batch_id = str(uuid4())
        batch = await self.repo.create_batch_with_items(
            self.db,
            batch_id=batch_id,
            user_id=user_id,
            team_id=team_id,
            name=plan["name"],
            status="draft",
            tz_name=plan["timezone"],
            channel_configs=plan["channel_configs"],
            items=plan["items"],
            confirmed=False,
        )
        batch["quota_estimate"] = plan["quota_estimate"]
        if payload.get("confirm") is True:
            confirmed_batch = await self.confirm_batch(user_id, batch_id, team_id=team_id)
            confirmed_batch["quota_estimate"] = plan["quota_estimate"]
            return confirmed_batch
        return batch

    async def list_batches(
        self, user_id: str, *, team_id: Optional[str] = None, limit: int = 30
    ) -> List[Dict[str, Any]]:
        return await self.repo.list_batches(self.db, user_id, team_id=team_id, limit=limit)

    async def get_batch(
        self, user_id: str, batch_id: str, *, team_id: Optional[str] = None
    ) -> Dict[str, Any]:
        batch = await self.repo.get_batch(self.db, user_id, batch_id, team_id=team_id)
        if not batch:
            raise YouTubePublishingError("Publication batch not found.", status_code=404)
        return batch

    async def confirm_batch(
        self, user_id: str, batch_id: str, *, team_id: Optional[str] = None
    ) -> Dict[str, Any]:
        batch = await self.get_batch(user_id, batch_id, team_id=team_id)
        if batch["status"] != "draft":
            raise YouTubePublishingError(
                f"Only draft batches can be confirmed (status is '{batch['status']}')."
            )
        draft_items = [item for item in batch["items"] if item["status"] == "draft"]
        if not draft_items:
            raise YouTubePublishingError("This draft batch has no items left to schedule.")

        now = datetime.now(timezone.utc)
        for item in draft_items:
            if item["publish_mode"] == "scheduled":
                sched = _parse_dt(item.get("scheduled_at"))
                if not sched or sched <= now:
                    raise YouTubePublishingError(
                        f"Item '{item['title']}' has a scheduled time in the past. Update its slot before confirming."
                    )

        queued_ids = await self.repo.confirm_batch_items(
            self.db, user_id, batch_id, team_id=team_id
        )
        for idx, item_id in enumerate(queued_ids):
            await self._enqueue_upload(item_id, attempt=0, defer_seconds=idx * 2)
        return await self.get_batch(user_id, batch_id, team_id=team_id)

    async def pause_batch(
        self, user_id: str, batch_id: str, *, team_id: Optional[str] = None
    ) -> Dict[str, Any]:
        await self.get_batch(user_id, batch_id, team_id=team_id)
        await self.repo.pause_batch_items(self.db, user_id, batch_id, team_id=team_id)
        return await self.get_batch(user_id, batch_id, team_id=team_id)

    async def resume_batch(
        self, user_id: str, batch_id: str, *, team_id: Optional[str] = None
    ) -> Dict[str, Any]:
        await self.get_batch(user_id, batch_id, team_id=team_id)
        resumed_ids = await self.repo.resume_batch_items(
            self.db, user_id, batch_id, team_id=team_id
        )
        for idx, item_id in enumerate(resumed_ids):
            item = await self.repo.get_item(self.db, item_id)
            attempt = int(item["attempt_count"]) if item else 0
            await self._enqueue_upload(item_id, attempt=attempt, defer_seconds=idx * 2)
        return await self.get_batch(user_id, batch_id, team_id=team_id)

    async def cancel_batch(
        self, user_id: str, batch_id: str, *, team_id: Optional[str] = None
    ) -> Dict[str, Any]:
        await self.get_batch(user_id, batch_id, team_id=team_id)
        await self.repo.cancel_batch_items(self.db, user_id, batch_id, team_id=team_id)
        return await self.get_batch(user_id, batch_id, team_id=team_id)

    # ------------------------------------------------------------------
    # Item-level actions
    # ------------------------------------------------------------------
    async def list_items(
        self,
        user_id: str,
        *,
        team_id: Optional[str] = None,
        batch_id: Optional[str] = None,
        social_account_id: Optional[str] = None,
        status_group: Optional[str] = None,
        limit: int = 200,
    ) -> List[Dict[str, Any]]:
        group_map = {
            "draft": ["draft"],
            "queue": ["queued", "uploading", "uploaded", "processing", "publishing", "paused"],
            "scheduled": ["scheduled"],
            "history": ["published", "cancelled"],
            "failed": ["failed", "needs_attention", "connection_expired"],
        }
        statuses = group_map.get(status_group) if status_group else None
        return await self.repo.list_items(
            self.db,
            user_id,
            team_id=team_id,
            batch_id=batch_id,
            social_account_id=social_account_id,
            statuses=statuses,
            limit=limit,
        )

    async def update_item(
        self,
        user_id: str,
        item_id: str,
        payload: Dict[str, Any],
        *,
        team_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        item = await self.repo.get_item(
            self.db, item_id, user_id=user_id, team_id=team_id
        )
        if not item:
            raise YouTubePublishingError("Publication item not found.", status_code=404)
        if item["status"] not in {"draft", "paused", "queued"}:
            raise YouTubePublishingError(
                f"Cannot edit item while status is '{item['status']}'."
            )

        tz_name = parse_timezone(
            payload.get("display_timezone") or item.get("display_timezone") or DEFAULT_TIMEZONE
        ).key
        next_mode = str(payload.get("publish_mode") or item["publish_mode"]).strip().lower()
        next_scheduled_at = _parse_dt(item.get("scheduled_at"))
        if "scheduled_at" in payload:
            raw_sched = payload.get("scheduled_at")
            next_scheduled_at = (
                parse_schedule_datetime(raw_sched, tz_name) if raw_sched else None
            )
        if next_mode == "scheduled" and next_scheduled_at is None:
            raise YouTubePublishingError("Scheduled items require a scheduled_at timestamp.")

        next_privacy = (
            "private"
            if next_mode == "scheduled"
            else str(payload.get("privacy_status") or item["privacy_status"]).strip().lower()
        )
        next_title = str(payload.get("title") if payload.get("title") is not None else item["title"]).strip()
        next_desc = str(
            payload.get("description")
            if "description" in payload and payload["description"] is not None
            else item["description"]
        )
        raw_tags = payload.get("tags") if "tags" in payload else item["tags"]
        if isinstance(raw_tags, str):
            next_tags = [t.strip() for t in raw_tags.split(",") if t.strip()]
        else:
            next_tags = list(raw_tags or [])
        next_cat_id = (
            payload.get("category_id")
            if "category_id" in payload
            else item.get("category_id")
        )
        next_cat_name = (
            payload.get("category_name")
            if "category_name" in payload
            else item.get("category_name")
        )
        next_notify = bool(
            payload["notify_subscribers"]
            if "notify_subscribers" in payload
            else item.get("notify_subscribers", True)
        )
        next_lang = (
            payload.get("language")
            if "language" in payload
            else item.get("language")
        )
        next_sub_content = (
            _normalize_subtitle_content(payload.get("subtitle_content"))
            if "subtitle_content" in payload
            else item.get("subtitle_content")
        )
        next_sub_lang_raw = (
            payload.get("subtitle_language")
            if "subtitle_language" in payload
            else item.get("subtitle_language")
        ) or next_lang or "en"
        try:
            next_sub_lang = (
                validate_bcp47_language(next_sub_lang_raw) if next_sub_content else None
            )
            next_sub_name = (
                (str(payload.get("subtitle_name") or item.get("subtitle_name") or "Subtitles").strip()[:100] or "Subtitles")
                if next_sub_content
                else None
            )
            validated = validate_youtube_metadata(
                title=next_title,
                description=next_desc,
                tags=next_tags,
                category_id=next_cat_id,
                language=next_lang,
                privacy_status=next_privacy,
                publish_at=next_scheduled_at if next_mode == "scheduled" else None,
            )
        except ValueError as exc:
            raise YouTubePublishingError(str(exc)) from exc

        updated = await self.repo.update_item_fields(
            self.db,
            user_id,
            item_id,
            fields={
                "title": validated["title"],
                "description": validated["description"],
                "tags": validated["tags"],
                "category_id": validated["category_id"],
                "category_name": next_cat_name,
                "language": validated["language"],
                "subtitle_content": next_sub_content,
                "subtitle_language": next_sub_lang,
                "subtitle_name": next_sub_name,
                "subtitle_status": "pending" if next_sub_content else None,
                "privacy_status": validated["privacy_status"],
                "notify_subscribers": next_notify,
                "publish_mode": next_mode,
                "scheduled_at": next_scheduled_at if next_mode == "scheduled" else None,
                "display_timezone": tz_name,
            },
            team_id=team_id,
        )
        if not updated:
            raise YouTubePublishingError("Item moved to active upload and can no longer be edited.")
        return updated

    async def pause_item(
        self, user_id: str, item_id: str, *, team_id: Optional[str] = None
    ) -> Dict[str, Any]:
        updated = await self.repo.transition_item_status(
            self.db,
            user_id,
            item_id,
            from_statuses=PAUSABLE_ITEM_STATUSES,
            to_status="paused",
            clear_error=False,
            team_id=team_id,
        )
        if not updated:
            raise YouTubePublishingError("Only queued items can be paused.")
        return updated

    async def resume_item(
        self, user_id: str, item_id: str, *, team_id: Optional[str] = None
    ) -> Dict[str, Any]:
        updated = await self.repo.transition_item_status(
            self.db,
            user_id,
            item_id,
            from_statuses=RESUMABLE_ITEM_STATUSES,
            to_status="queued",
            team_id=team_id,
        )
        if not updated:
            raise YouTubePublishingError("Only paused items can be resumed.")
        await self._enqueue_upload(updated["id"], attempt=updated["attempt_count"])
        return updated

    async def cancel_item(
        self, user_id: str, item_id: str, *, team_id: Optional[str] = None
    ) -> Dict[str, Any]:
        updated = await self.repo.transition_item_status(
            self.db,
            user_id,
            item_id,
            from_statuses=CANCELLABLE_ITEM_STATUSES,
            to_status="cancelled",
            clear_error=False,
            team_id=team_id,
        )
        if not updated:
            raise YouTubePublishingError("Only draft, queued, or paused items can be cancelled.")
        return updated

    async def retry_item(
        self, user_id: str, item_id: str, *, team_id: Optional[str] = None
    ) -> Dict[str, Any]:
        item = await self.repo.get_item(
            self.db, item_id, user_id=user_id, team_id=team_id
        )
        if not item:
            raise YouTubePublishingError("Publication item not found.", status_code=404)
        if item["status"] not in RETRYABLE_ITEM_STATUSES:
            raise YouTubePublishingError(
                f"Only failed, cancelled, or attention items can be retried (status is '{item['status']}')."
            )
        if not item.get("social_account_id"):
            raise YouTubePublishingError("This item's YouTube channel was disconnected.")
        channel = await self.repo.get_channel(
            self.db, user_id, item["social_account_id"], team_id=team_id
        )
        if not channel or channel.get("revoked_at"):
            raise YouTubePublishingError("The YouTube channel for this item is disconnected.")
        if channel.get("status") != "active":
            raise YouTubePublishingError(
                f"Reconnect channel '{channel['channel_title']}' before retrying this upload."
            )

        updated = await self.repo.transition_item_status(
            self.db,
            user_id,
            item_id,
            from_statuses=RETRYABLE_ITEM_STATUSES,
            to_status="queued",
            team_id=team_id,
        )
        if not updated:
            raise YouTubePublishingError("This item is already queued for retry.")
        await self._enqueue_upload(updated["id"], attempt=updated["attempt_count"])
        return updated

    async def delete_item(
        self,
        user_id: str,
        item_id: str,
        *,
        team_id: Optional[str] = None,
        delete_youtube: bool = False,
    ) -> bool:
        if delete_youtube:
            existing = await self.repo.get_item(
                self.db, item_id, user_id=user_id, team_id=team_id
            )
            if existing and existing.get("youtube_video_id") and existing.get("social_account_id"):
                ch = await self.repo.get_channel_with_tokens(self.db, str(existing["social_account_id"]))
                if ch:
                    try:
                        token = await self._get_valid_access_token(ch)
                        await run_in_thread(
                            self._provider.delete_video, token, str(existing["youtube_video_id"])
                        )
                    except SocialProviderError as exc:
                        raise YouTubePublishingError(str(exc), status_code=400) from exc
        deleted = await self.repo.delete_item(
            self.db, user_id, item_id, team_id=team_id
        )
        if not deleted:
            existing = await self.repo.get_item(
                self.db, item_id, user_id=user_id, team_id=team_id
            )
            if existing:
                raise YouTubePublishingError("Wait for the active upload to finish before removing it.")
            return False
        return True

    async def _enqueue_upload(
        self, item_id: str, *, attempt: int = 0, defer_seconds: int = 0
    ) -> None:
        kwargs: Dict[str, Any] = {"_job_id": f"ytpub:{item_id}:{attempt}"}
        if defer_seconds > 0:
            kwargs["_defer_by"] = timedelta(seconds=defer_seconds)
        try:
            await self.queue_adapter.enqueue_job(UPLOAD_JOB_NAME, item_id, **kwargs)
        except DuplicateJobError:
            logger.info("YouTube upload job for item %s attempt %s already queued", item_id, attempt)

    # ------------------------------------------------------------------
    # Worker execution: resumable upload + verification
    # ------------------------------------------------------------------
    @media_work
    async def process_publication_item(self, item_id: str) -> Dict[str, Any]:
        """Claim and execute one YouTube upload/scheduling job idempotently."""
        item = await self.repo.get_item(self.db, item_id)
        if not item:
            raise YouTubePublishingError(f"Publication item {item_id} not found", status_code=404)
        if item["status"] != "queued":
            logger.info("Skipping YouTube item %s in status %s", item_id, item["status"])
            return item

        claimed = await self.repo.claim_item_for_upload(self.db, item_id)
        if not claimed:
            return await self.repo.get_item(self.db, item_id) or item
        item = claimed
        attempt_no = int(item["attempt_count"] or 1)
        attempt_id = await self.repo.create_upload_attempt(
            self.db, item_id=item_id, attempt_number=attempt_no
        )

        account_id = item.get("social_account_id")
        channel = (
            await self.repo.get_channel_with_tokens(self.db, account_id)
            if account_id
            else None
        )
        if not channel or channel.get("revoked_at"):
            msg = "The connected YouTube channel was disconnected before upload."
            await self.repo.update_item_upload_state(
                self.db, item_id, status="connection_expired", last_error=msg
            )
            await self.repo.finish_upload_attempt(
                self.db, attempt_id, status="connection_expired", error_message=msg
            )
            return await self.repo.get_item(self.db, item_id) or item

        if channel.get("status") == "reauth_required":
            msg = "Reconnect this YouTube channel before uploading."
            await self.repo.update_item_upload_state(
                self.db, item_id, status="connection_expired", last_error=msg
            )
            await self.repo.finish_upload_attempt(
                self.db, attempt_id, status="connection_expired", error_message=msg
            )
            return await self.repo.get_item(self.db, item_id) or item

        try:
            access_token = await self._get_valid_access_token(channel)

            # Verify authorized channel identity before uploading anything.
            authorized_channels = await run_in_thread(
                self._provider.fetch_channels, access_token
            )
            matched_channel = next(
                (
                    c
                    for c in authorized_channels
                    if c["channel_id"] == item["expected_channel_id"]
                ),
                None,
            )
            if not matched_channel:
                msg = (
                    f"Channel identity mismatch: OAuth token is not authorized for channel "
                    f"{item['expected_channel_id']}. Reconnect the intended channel."
                )
                await self.repo.update_item_upload_state(
                    self.db, item_id, status="needs_attention", last_error=msg
                )
                await self.repo.finish_upload_attempt(
                    self.db, attempt_id, status="channel_mismatch", error_message=msg
                )
                return await self.repo.get_item(self.db, item_id) or item

            await self.repo.mark_channel_verified(
                self.db,
                channel["id"],
                channel_title=matched_channel.get("title"),
                custom_url=matched_channel.get("custom_url"),
                thumbnail_url=matched_channel.get("thumbnail_url"),
            )

            # Duplicate prevention: if a previous attempt already recorded a YouTube video ID,
            # inspect that video rather than starting a second upload.
            if item.get("youtube_video_id"):
                statuses = await run_in_thread(
                    self._provider.fetch_videos_status,
                    access_token,
                    [item["youtube_video_id"]],
                )
                existing_video = statuses.get(item["youtube_video_id"])
                if existing_video:
                    return await self._finalize_video_payload(
                        item, existing_video, attempt_id, access_token=access_token
                    )

            local_path = await self._resolve_local_media_path(item)
            total_bytes = os.path.getsize(local_path)
            await self.repo.update_item_upload_state(
                self.db, item_id, total_bytes=total_bytes
            )

            sched_dt = (
                _parse_dt(item.get("scheduled_at"))
                if item["publish_mode"] == "scheduled"
                else None
            )
            if item["publish_mode"] == "scheduled" and (
                not sched_dt or sched_dt <= datetime.now(timezone.utc)
            ):
                raise SocialProviderError(
                    "Scheduled publish time is already in the past. Reschedule to a future time.",
                    rejected=True,
                )

            # Check existing resumable session URL if recovering from an interrupted upload.
            raw_row = await self._get_raw_resumable_session_url(item_id)
            session_url = raw_row
            start_byte = 0
            recovered_payload: Optional[Dict[str, Any]] = None

            if session_url:
                state_kind, state_val = await run_in_thread(
                    self._provider.query_resumable_upload_status,
                    session_url,
                    access_token,
                    total_bytes,
                )
                if state_kind == "complete":
                    recovered_payload = state_val
                elif state_kind == "incomplete":
                    start_byte = int(state_val or 0)
                else:
                    session_url = None

            if recovered_payload is None:
                if not session_url:
                    session_url = await run_in_thread(
                        self._provider.init_resumable_upload,
                        access_token,
                        file_size=total_bytes,
                        title=item["title"],
                        description=item["description"],
                        tags=list(item.get("tags") or []),
                        category_id=item.get("category_id"),
                        language=item.get("language"),
                        privacy_status=item.get("privacy_status") or "private",
                        publish_at=sched_dt,
                        notify_subscribers=bool(item.get("notify_subscribers", True)),
                    )
                    await self.repo.update_item_upload_state(
                        self.db,
                        item_id,
                        resumable_session_url=session_url,
                        bytes_uploaded=0,
                        upload_progress=0,
                    )

                offset = max(0, min(start_byte, total_bytes))
                while offset < total_bytes:
                    chunk_kind, chunk_val = await run_in_thread(
                        self._provider.upload_resumable_chunk,
                        session_url,
                        access_token,
                        local_path,
                        offset=offset,
                        total_bytes=total_bytes,
                    )
                    if chunk_kind == "complete":
                        recovered_payload = chunk_val
                        break
                    offset = int(chunk_val or 0)
                    pct = min(99, int((offset * 100) / max(1, total_bytes)))
                    await self.repo.update_item_upload_state(
                        self.db,
                        item_id,
                        bytes_uploaded=offset,
                        upload_progress=pct,
                    )
                if recovered_payload is None:
                    raise SocialProviderError(
                        "YouTube resumable upload ended without a confirmation payload.",
                        outcome_unknown=True,
                    )

            await self.repo.update_item_upload_state(
                self.db,
                item_id,
                status="uploaded",
                bytes_uploaded=total_bytes,
                upload_progress=100,
                resumable_session_url=None,
            )
            await self.repo.increment_daily_quota(self.db, uploads=1, units=1600)

            # Ensure we have full snippet/status/processingDetails for strict verification.
            video_id = recovered_payload.get("id")
            if video_id and (
                "snippet" not in recovered_payload
                or "status" not in recovered_payload
                or "processingDetails" not in recovered_payload
            ):
                fetched = await run_in_thread(
                    self._provider.fetch_videos_status, access_token, [video_id]
                )
                if video_id in fetched:
                    recovered_payload = fetched[video_id]

            return await self._finalize_video_payload(
                item, recovered_payload, attempt_id, access_token=access_token
            )

        except SocialProviderError as exc:
            return await self._handle_upload_error(
                item, channel, attempt_id, attempt_no, exc
            )
        except ValueError as exc:
            err = SocialProviderError(str(exc), rejected=True)
            return await self._handle_upload_error(
                item, channel, attempt_id, attempt_no, err
            )
        except Exception as exc:  # noqa: BLE001
            logger.error(
                "Unexpected error uploading YouTube item %s (%s): %s",
                item_id,
                type(exc).__name__,
                redact(exc),
            )
            err = SocialProviderError(
                f"Unexpected error ({type(exc).__name__}): {exc}",
                retryable=True,
            )
            return await self._handle_upload_error(
                item, channel, attempt_id, attempt_no, err
            )

    async def _finalize_video_payload(
        self,
        item: Dict[str, Any],
        payload: Dict[str, Any],
        attempt_id: str,
        *,
        access_token: Optional[str] = None,
    ) -> Dict[str, Any]:
        item_id = item["id"]
        video_id = payload.get("id")
        if not video_id:
            msg = "YouTube returned an upload response without a video ID."
            await self.repo.update_item_upload_state(
                self.db, item_id, status="needs_attention", last_error=msg
            )
            await self.repo.finish_upload_attempt(
                self.db, attempt_id, status="outcome_unknown", error_message=msg
            )
            return await self.repo.get_item(self.db, item_id) or item

        snippet = payload.get("snippet") or {}
        returned_channel_id = snippet.get("channelId")
        if returned_channel_id and returned_channel_id != item["expected_channel_id"]:
            msg = (
                f"Channel mismatch on uploaded video {video_id}: YouTube returned channel "
                f"{returned_channel_id} instead of {item['expected_channel_id']}."
            )
            await self.repo.update_item_upload_state(
                self.db,
                item_id,
                status="needs_attention",
                youtube_video_id=video_id,
                youtube_video_url=f"https://www.youtube.com/watch?v={video_id}",
                last_error=msg,
            )
            await self.repo.finish_upload_attempt(
                self.db, attempt_id, status="channel_mismatch", error_message=msg
            )
            return await self.repo.get_item(self.db, item_id) or item

        status_obj = payload.get("status") or {}
        processing_obj = payload.get("processingDetails") or {}
        proc_status = processing_obj.get("processingStatus") or status_obj.get("uploadStatus")
        confirmed_publish_at = _parse_dt(status_obj.get("publishAt"))
        privacy_status = (status_obj.get("privacyStatus") or "").lower()
        video_url = f"https://www.youtube.com/shorts/{video_id}"

        if item["publish_mode"] == "scheduled":
            if privacy_status != "private" or confirmed_publish_at is None:
                msg = (
                    f"Video {video_id} uploaded, but YouTube did not confirm private scheduled publishAt "
                    f"(privacyStatus={privacy_status or 'unknown'})."
                )
                await self.repo.update_item_upload_state(
                    self.db,
                    item_id,
                    status="needs_attention",
                    youtube_video_id=video_id,
                    youtube_video_url=video_url,
                    youtube_processing_status=proc_status,
                    last_error=msg,
                )
                await self.repo.finish_upload_attempt(
                    self.db, attempt_id, status="needs_attention", error_message=msg
                )
                return await self.repo.get_item(self.db, item_id) or item

            final_status = "processing" if proc_status == "processing" else "scheduled"
            await self.repo.update_item_upload_state(
                self.db,
                item_id,
                status=final_status,
                youtube_video_id=video_id,
                youtube_video_url=video_url,
                youtube_processing_status=proc_status,
                youtube_confirmed_publish_at=confirmed_publish_at,
                last_error=None,
            )
        else:
            final_status = "processing" if proc_status == "processing" else "published"
            await self.repo.update_item_upload_state(
                self.db,
                item_id,
                status=final_status,
                youtube_video_id=video_id,
                youtube_video_url=video_url,
                youtube_processing_status=proc_status,
                published_at=datetime.now(timezone.utc) if final_status == "published" else None,
                last_error=None,
            )

        await self.repo.finish_upload_attempt(
            self.db,
            attempt_id,
            status="succeeded",
            bytes_uploaded=int(item.get("total_bytes") or item.get("bytes_uploaded") or 0),
        )
        if (
            access_token
            and item.get("subtitle_content")
            and item.get("subtitle_status") != "uploaded"
        ):
            try:
                await run_in_thread(
                    self._provider.upload_caption,
                    access_token,
                    video_id=video_id,
                    subtitle_content=item["subtitle_content"],
                    language=item.get("subtitle_language") or item.get("language") or "en",
                    name=item.get("subtitle_name") or "Subtitles",
                )
                await self.repo.update_item_upload_state(
                    self.db,
                    item_id,
                    subtitle_status="uploaded",
                    subtitle_error=None,
                )
            except SocialProviderError as exc:
                await self.repo.update_item_upload_state(
                    self.db,
                    item_id,
                    subtitle_status="permission_required" if exc.reauth else "failed",
                    subtitle_error=str(exc)[:1000],
                )
            except Exception as exc:  # noqa: BLE001
                await self.repo.update_item_upload_state(
                    self.db,
                    item_id,
                    subtitle_status="failed",
                    subtitle_error=str(exc)[:1000],
                )
        return await self.repo.get_item(self.db, item_id) or item

    async def _handle_upload_error(
        self,
        item: Dict[str, Any],
        channel: Dict[str, Any],
        attempt_id: str,
        attempt_no: int,
        exc: SocialProviderError,
    ) -> Dict[str, Any]:
        item_id = item["id"]
        message = str(exc)[:2000]

        if exc.reauth or exc.revoked:
            await self.repo.set_channel_status(
                self.db, channel["id"], "reauth_required", message
            )
            await self.repo.update_item_upload_state(
                self.db, item_id, status="connection_expired", last_error=message
            )
            await self.repo.finish_upload_attempt(
                self.db, attempt_id, status="connection_expired", error_message=message
            )
            return await self.repo.get_item(self.db, item_id) or item

        if exc.quota_exceeded:
            await self.repo.update_item_upload_state(
                self.db,
                item_id,
                status="failed",
                last_error=f"YouTube daily project upload quota exceeded: {message}",
            )
            await self.repo.finish_upload_attempt(
                self.db,
                attempt_id,
                status="failed",
                error_code="quotaExceeded",
                error_message=message,
            )
            return await self.repo.get_item(self.db, item_id) or item

        if exc.outcome_unknown:
            await self.repo.update_item_upload_state(
                self.db,
                item_id,
                status="needs_attention",
                last_error=f"{message} {OUTCOME_UNKNOWN_MESSAGE}".strip(),
            )
            await self.repo.finish_upload_attempt(
                self.db, attempt_id, status="outcome_unknown", error_message=message
            )
            return await self.repo.get_item(self.db, item_id) or item

        can_retry = exc.retryable and not exc.rejected and attempt_no < MAX_UPLOAD_ATTEMPTS
        if can_retry:
            delay_seconds = min(3600, 60 * (2 ** (attempt_no - 1)))
            next_retry_at = datetime.now(timezone.utc) + timedelta(seconds=delay_seconds)
            await self.repo.update_item_upload_state(
                self.db,
                item_id,
                status="queued",
                next_retry_at=next_retry_at,
                last_error=message,
                **({"resumable_session_url": None} if exc.rejected else {}),
            )
            await self.repo.finish_upload_attempt(
                self.db, attempt_id, status="retryable_error", error_message=message
            )
            await self._enqueue_upload(item_id, attempt=attempt_no, defer_seconds=delay_seconds)
        else:
            await self.repo.update_item_upload_state(
                self.db,
                item_id,
                status="failed",
                last_error=message,
                **({"resumable_session_url": None} if exc.rejected else {}),
            )
            await self.repo.finish_upload_attempt(
                self.db, attempt_id, status="failed", error_message=message
            )
        return await self.repo.get_item(self.db, item_id) or item

    async def _resolve_local_media_path(self, item: Dict[str, Any]) -> str:
        reference = item.get("source_file_path") or ""
        if not reference:
            raise SocialProviderError(
                "Source clip file is missing; regenerate the clip first.",
                rejected=True,
            )
        missing = SocialProviderError(
            "Clip media file no longer exists in storage.",
            rejected=True,
        )
        try:
            if reference.startswith("upload://") and not reference.startswith("upload://s3/"):
                materialized = await materialize_stored_upload(reference)
                if not materialized or not Path(materialized).exists():
                    raise missing
                return str(materialized)
            if is_s3(reference):
                local = await run_in_thread(self.storage.local_path, reference)
                return str(local)
        except SocialProviderError:
            raise
        except STORAGE_ERRORS as exc:
            code = (getattr(exc, "response", None) or {}).get("Error", {}).get("Code")
            if code in {"404", "NoSuchKey", "NotFound"}:
                raise missing from exc
            raise SocialProviderError(
                f"Clip storage temporarily unavailable ({type(exc).__name__}).",
                retryable=True,
            ) from exc

        if not Path(reference).exists():
            raise missing
        return reference

    async def _get_raw_resumable_session_url(self, item_id: str) -> Optional[str]:
        from sqlalchemy import text

        row = (
            await self.db.execute(
                text("SELECT resumable_session_url FROM youtube_publication_items WHERE id = :id"),
                {"id": item_id},
            )
        ).fetchone()
        return row.resumable_session_url if row else None

    # ------------------------------------------------------------------
    # Cron sync: processing -> scheduled / published & retry queue sweep
    # ------------------------------------------------------------------
    async def sync_active_publications(self) -> Dict[str, int]:
        stale_swept = await self.repo.fail_stale_uploading_items(
            self.db, older_than_seconds=STALE_UPLOADING_SECONDS
        )
        due_retries = await self.repo.list_due_retry_items(self.db, limit=50)
        for item in due_retries:
            await self._enqueue_upload(item["id"], attempt=item["attempt_count"])

        sync_items = await self.repo.list_items_for_status_sync(self.db, limit=100)
        by_account: Dict[str, List[Dict[str, Any]]] = {}
        for item in sync_items:
            if item.get("social_account_id") and item.get("youtube_video_id"):
                by_account.setdefault(item["social_account_id"], []).append(item)

        promoted = 0
        for account_id, items in by_account.items():
            channel = await self.repo.get_channel_with_tokens(self.db, account_id)
            if not channel or channel.get("revoked_at"):
                continue
            try:
                access_token = await self._get_valid_access_token(channel)
            except SocialProviderError:
                continue
            for offset in range(0, len(items), VIDEOS_PER_REQUEST):
                chunk = items[offset : offset + VIDEOS_PER_REQUEST]
                video_ids = [i["youtube_video_id"] for i in chunk]
                try:
                    statuses = await run_in_thread(
                        self._provider.fetch_videos_status, access_token, video_ids
                    )
                except SocialProviderError:
                    continue
                for item in chunk:
                    video = statuses.get(item["youtube_video_id"])
                    if not video:
                        continue
                    status_obj = video.get("status") or {}
                    proc_obj = video.get("processingDetails") or {}
                    proc_status = proc_obj.get("processingStatus") or status_obj.get("uploadStatus")
                    privacy = (status_obj.get("privacyStatus") or "").lower()
                    if proc_status in {"failed", "terminated"} or status_obj.get("uploadStatus") in {"rejected", "failed"}:
                        await self.repo.update_item_upload_state(
                            self.db,
                            item["id"],
                            status="failed",
                            youtube_processing_status=proc_status,
                            last_error=status_obj.get("rejectionReason") or "YouTube video processing failed.",
                        )
                        continue
                    if item["status"] in {"uploaded", "processing"} and proc_status != "processing":
                        if item["publish_mode"] == "scheduled":
                            await self.repo.update_item_upload_state(
                                self.db,
                                item["id"],
                                status="scheduled",
                                youtube_processing_status=proc_status,
                            )
                            promoted += 1
                        else:
                            await self.repo.update_item_upload_state(
                                self.db,
                                item["id"],
                                status="published",
                                youtube_processing_status=proc_status,
                                published_at=datetime.now(timezone.utc),
                            )
                            promoted += 1
                    elif item["status"] == "scheduled" and privacy == "public":
                        await self.repo.update_item_upload_state(
                            self.db,
                            item["id"],
                            status="published",
                            youtube_processing_status=proc_status,
                            published_at=datetime.now(timezone.utc),
                        )
                        promoted += 1

        return {
            "stale_swept": len(stale_swept),
            "retried_enqueued": len(due_retries),
            "promoted": promoted,
        }
