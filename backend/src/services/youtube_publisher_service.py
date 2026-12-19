"""Service layer for Clips-Cast-YT YouTube Publishing Center."""

from __future__ import annotations

import base64
import hashlib
import inspect
import logging
import os
import secrets
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional
from uuid import uuid4

from cryptography.exceptions import InvalidTag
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
    _optional_bool,
)
from ..social.base import OUTCOME_UNKNOWN_MESSAGE, SocialProviderError, redact
from ..social.token_refresh_lock import youtube_token_refresh_lock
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
    has_analytics_scope,
    has_caption_scope,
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
    return candidate[:55]


def _default_clip_description(clip: Dict[str, Any]) -> str:
    text = (clip.get("text") or "").strip()
    return text[:5000]


def _default_upload_title(source_title: Optional[str], upload_url: str) -> str:
    candidate = (source_title or upload_url.rsplit("/", 1)[-1] or "Uploaded Video").strip()
    for ext in (".mp4", ".mov", ".mkv", ".webm", ".m4v", ".avi"):
        if candidate.lower().endswith(ext):
            candidate = candidate[: -len(ext)]
            break
    return (candidate or "Uploaded Video")[:100]


def _optional_tri_state(value: Any, field_name: str) -> Optional[bool]:
    """Parse tri-state disclosure values without inventing False for unanswered fields."""
    if value is None:
        return None
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)) and value in (0, 1):
        return bool(value)
    if isinstance(value, str):
        normalized = value.strip().lower()
        if normalized in {"", "none", "null", "not_decided", "not decided", "undecided", "unknown"}:
            return None
        if normalized in {"true", "yes", "1"}:
            return True
        if normalized in {"false", "no", "0"}:
            return False
    raise YouTubePublishingError(
        f"{field_name} must be true ('Yes'), false ('No'), or null ('Not decided')."
    )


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
        include_caption_scope: bool = False,
    ) -> Dict[str, Any]:
        self._ensure_oauth_configured()
        raw_mode = (mode or "connect").strip().lower()
        if raw_mode == "caption_scope":
            normalized_mode = "caption_scope"
        elif raw_mode == "reconnect":
            normalized_mode = "reconnect"
        else:
            normalized_mode = "connect"

        effective_caption_scope = bool(
            include_caption_scope or normalized_mode == "caption_scope"
        )
        if normalized_mode in {"reconnect", "caption_scope"}:
            if not target_account_id:
                raise YouTubePublishingError(
                    "target_account_id is required when reconnecting or granting caption permission."
                )
            existing = await self.repo.get_channel(
                self.db, user_id, target_account_id, team_id=team_id
            )
            if not existing or existing.get("revoked_at"):
                raise YouTubePublishingError("YouTube channel not found.", status_code=404)
            if has_caption_scope(existing.get("scopes")):
                effective_caption_scope = True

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
        auth_kwargs: Dict[str, Any] = {
            "state": state,
            "redirect_uri": redirect_uri,
            "code_challenge": code_challenge,
            "select_account": normalized_mode != "caption_scope",
        }
        try:
            sig = inspect.signature(self._provider.build_authorize_url)
            if "include_caption_scope" in sig.parameters or any(
                p.kind == inspect.Parameter.VAR_KEYWORD for p in sig.parameters.values()
            ):
                auth_kwargs["include_caption_scope"] = effective_caption_scope
        except (TypeError, ValueError):
            pass
        authorize_url = self._provider.build_authorize_url(**auth_kwargs)
        return {
            "authorize_url": authorize_url,
            "state": state,
            "redirect_uri": redirect_uri,
            "mode": normalized_mode,
            "include_caption_scope": effective_caption_scope,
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

        # Reconnecting or upgrading caption permission on a specific channel:
        # verify the authorized grant owns the expected channel ID and preserve existing refresh token.
        if state_row.get("mode") in {"reconnect", "caption_scope"} and target_account_id:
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
                "mode": state_row.get("mode"),
                "caption_scope_granted": has_caption_scope(tokens.scopes),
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

    @asynccontextmanager
    async def _refresh_lock(self, account_id: str):
        """Serialize token refreshes for this channel across requests/workers."""
        async with youtube_token_refresh_lock(self.db, account_id):
            yield

    def _decrypt_channel_tokens(
        self, channel_with_tokens: Dict[str, Any]
    ) -> tuple[str, Optional[str]]:
        access_enc = channel_with_tokens.get("access_token_encrypted") or ""
        refresh_enc = channel_with_tokens.get("refresh_token_encrypted")
        try:
            access_token = (
                decrypt_youtube_token(access_enc, self.config) if access_enc else ""
            )
            refresh_token = (
                decrypt_youtube_token(refresh_enc, self.config) if refresh_enc else None
            )
        except (TokenEncryptionConfigError, InvalidTag, ValueError) as exc:
            raise SocialProviderError(
                f"Stored YouTube credentials could not be decrypted ({type(exc).__name__}). "
                "Check token encryption configuration and reconnect the channel if needed."
            ) from exc
        return access_token, refresh_token

    @staticmethod
    def _needs_refresh(
        access_token: str,
        refresh_token: Optional[str],
        expires_at: Optional[datetime],
        *,
        now: Optional[datetime] = None,
    ) -> bool:
        ref = now or datetime.now(timezone.utc)
        return bool(
            refresh_token
            and (
                not access_token
                or expires_at is None
                or expires_at - ref < timedelta(minutes=5)
            )
        )

    async def _revoke_refreshed_tokens_best_effort(
        self,
        access_token: Optional[str],
        refresh_token: Optional[str],
    ) -> None:
        """Revoke a freshly minted grant if the channel disappeared mid-refresh."""
        if not access_token and not refresh_token:
            return
        if not getattr(self._provider, "is_configured", True):
            return
        try:
            await run_in_thread(
                self._provider.revoke_tokens, access_token, refresh_token
            )
        except Exception as exc:  # noqa: BLE001 - best-effort cleanup
            logger.warning(
                "Best-effort Google token revocation failed after a channel was disconnected (%s)",
                type(exc).__name__,
            )

    async def _get_valid_access_token(self, channel_with_tokens: Dict[str, Any]) -> str:
        account_id = str(channel_with_tokens.get("id") or "")
        if not account_id:
            raise SocialProviderError(
                "Stored YouTube credentials are missing an account reference; reconnect this channel.",
                reauth=True,
            )
        if channel_with_tokens.get("revoked_at"):
            raise SocialProviderError(
                "This YouTube channel was disconnected before publishing.",
                reauth=True,
            )
        access_token, refresh_token = self._decrypt_channel_tokens(channel_with_tokens)
        expires_at = _parse_dt(channel_with_tokens.get("token_expires_at"))

        if not self._needs_refresh(access_token, refresh_token, expires_at):
            if not access_token:
                raise SocialProviderError(
                    "Stored credentials are missing; reconnect this YouTube channel.",
                    reauth=True,
                )
            return access_token

        async with self._refresh_lock(account_id):
            # Another request may have refreshed the channel while we waited for
            # the lock. Re-read before contacting Google so one refresh response
            # (including a rotated refresh token) cannot overwrite another.
            fresh = await self.repo.get_channel_with_tokens(self.db, account_id)
            if not fresh or fresh.get("revoked_at"):
                raise SocialProviderError(
                    "This YouTube channel was disconnected before publishing.",
                    reauth=True,
                )
            fresh_access, fresh_refresh = self._decrypt_channel_tokens(fresh)
            fresh_expires_at = _parse_dt(fresh.get("token_expires_at"))
            if not self._needs_refresh(fresh_access, fresh_refresh, fresh_expires_at):
                if not fresh_access:
                    raise SocialProviderError(
                        "Stored credentials are missing; reconnect this YouTube channel.",
                        reauth=True,
                    )
                return fresh_access

            try:
                tokens = await run_in_thread(
                    self._provider.refresh_tokens, fresh_refresh
                )
            except SocialProviderError as exc:
                if exc.reauth or exc.revoked:
                    try:
                        await self.repo.set_channel_status(
                            self.db,
                            account_id,
                            "reauth_required",
                            str(exc),
                        )
                    except Exception as status_exc:  # noqa: BLE001 - keep original error
                        logger.warning(
                            "Could not flag YouTube channel %s for reconnection (%s)",
                            account_id,
                            type(status_exc).__name__,
                        )
                raise

            try:
                new_access_enc = encrypt_youtube_token(tokens.access_token, self.config)
                # Only persist a refresh token when Google actually rotated it.
                # Passing None keeps the column's existing encrypted value via
                # COALESCE, so a response without a replacement never clears it.
                rotated_refresh = bool(
                    tokens.refresh_token and tokens.refresh_token != fresh_refresh
                )
                new_refresh_enc = (
                    encrypt_youtube_token(tokens.refresh_token, self.config)
                    if rotated_refresh
                    else None
                )
            except Exception as exc:  # noqa: BLE001 - never surface token material
                logger.error(
                    "Could not encrypt refreshed YouTube credentials for channel %s (%s)",
                    account_id,
                    type(exc).__name__,
                )
                raise SocialProviderError(
                    "Refreshed YouTube credentials could not be encrypted. "
                    "Check token encryption configuration and retry."
                ) from exc

            try:
                stored = await self.repo.update_channel_tokens(
                    self.db,
                    account_id,
                    access_token_encrypted=new_access_enc,
                    refresh_token_encrypted=new_refresh_enc,
                    token_expires_at=tokens.expires_at,
                    token_key_version=YT_TOKEN_KEY_VERSION,
                    scopes=tokens.scopes or None,
                )
            except Exception as exc:
                try:
                    await self.db.rollback()
                except Exception:  # noqa: BLE001 - session may already be closed
                    pass
                logger.warning(
                    "Could not persist refreshed YouTube credentials for channel %s (%s)",
                    account_id,
                    type(exc).__name__,
                )
                raise SocialProviderError(
                    "Could not save refreshed YouTube credentials. Please retry."
                ) from exc

            if not stored:
                # The channel was disconnected while refreshing; the fresh grant
                # must not outlive the local account.
                await self._revoke_refreshed_tokens_best_effort(
                    tokens.access_token, tokens.refresh_token or fresh_refresh
                )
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
        if "default_paid_promotion" in payload:
            kwargs["update_default_paid_promotion"] = True
            kwargs["default_paid_promotion"] = _optional_tri_state(
                payload.get("default_paid_promotion"), "default_paid_promotion"
            )
        if "default_contains_synthetic_media" in payload:
            kwargs["update_default_contains_synthetic_media"] = True
            kwargs["default_contains_synthetic_media"] = _optional_tri_state(
                payload.get("default_contains_synthetic_media"),
                "default_contains_synthetic_media",
            )
        if "default_made_for_kids" in payload:
            kwargs["update_default_made_for_kids"] = True
            kwargs["default_made_for_kids"] = _optional_tri_state(
                payload.get("default_made_for_kids"), "default_made_for_kids"
            )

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
                    "Best-effort Google token revocation failed for channel %s (%s)",
                    account_id,
                    type(exc).__name__,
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

    async def refresh_all_channels(
        self, user_id: str, *, team_id: Optional[str] = None
    ) -> List[Dict[str, Any]]:
        """Re-fetch channel title, @handle, avatar, and status from YouTube for all connected channels."""
        channels = await self.repo.list_channels(self.db, user_id, team_id=team_id)
        for ch_summary in channels:
            acc_id = str(ch_summary["id"])
            ch = await self.repo.get_channel_with_tokens(self.db, acc_id)
            if not ch or ch.get("revoked_at"):
                continue
            try:
                token = await self._get_valid_access_token(ch)
                authorized = await run_in_thread(self._provider.fetch_channels, token)
                matched = next(
                    (c for c in authorized if c["channel_id"] == ch["external_account_id"]),
                    None,
                )
                if matched:
                    await self.repo.mark_channel_verified(
                        self.db,
                        acc_id,
                        channel_title=matched.get("title"),
                        custom_url=matched.get("custom_url"),
                        thumbnail_url=matched.get("thumbnail_url"),
                    )
            except SocialProviderError as exc:
                if exc.reauth or exc.revoked:
                    await self.repo.set_channel_status(
                        self.db, acc_id, "reauth_required", str(exc)
                    )
            except Exception:
                continue
        return await self.repo.list_channels(self.db, user_id, team_id=team_id)

    async def get_uploaded_analytics(
        self,
        user_id: str,
        *,
        team_id: Optional[str] = None,
        limit: int = 50,
        days: int = 30,
        channel_id: Optional[str] = None,
        refresh_channels: bool = False,
    ) -> Dict[str, Any]:
        """Fetch live YouTube statistics, Analytics API watch-time, retention, audience/device breakdowns, and category breakdowns."""
        if refresh_channels:
            await self.refresh_all_channels(user_id, team_id=team_id)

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
        video_analytics_map: Dict[str, Dict[str, Any]] = {}

        # Breakdown aggregators (filtered or combined)
        device_map: Dict[str, Dict[str, Any]] = {}
        age_gender_map: Dict[tuple[str, str], float] = {}
        age_gender_weight: Dict[tuple[str, str], float] = {}
        traffic_map: Dict[str, Dict[str, Any]] = {}
        location_map: Dict[str, Dict[str, Any]] = {}
        country_map: Dict[str, Dict[str, Any]] = {}

        analytics_available = False
        analytics_errors: List[str] = []
        channel_top_videos: List[Dict[str, Any]] = []

        channels = await self.repo.list_channels(self.db, user_id, team_id=team_id)
        per_channel_summaries: List[Dict[str, Any]] = []

        for ch_summary in channels:
            acc_id = str(ch_summary["id"])
            yt_channel_id = str(ch_summary.get("channel_id") or "")
            matches_filter = not channel_id or channel_id in {acc_id, yt_channel_id}
            scope_ok = has_analytics_scope(ch_summary.get("scopes"))

            ch = await self.repo.get_channel_with_tokens(self.db, acc_id)
            ch_report_available = False
            ch_error: Optional[str] = None
            ch_daily_rows: List[Dict[str, Any]] = []
            ch_sub_count: Optional[int] = None
            ch_lifetime_views: Optional[int] = None
            ch_lifetime_videos: Optional[int] = None
            ch_watch_minutes = 0.0
            ch_report_views = 0
            ch_engaged_views = 0
            ch_has_engaged = False
            ch_avg_pct_vals: List[float] = []
            ch_avg_dur_vals: List[float] = []
            ch_subs_gained = 0
            ch_subs_lost = 0
            ch_likes = 0
            ch_comments = 0
            ch_shares = 0

            if ch and not ch.get("revoked_at"):
                try:
                    token = await self._get_valid_access_token(ch)
                    # Fetch live Data API v3 channel info & stats (and keep name/handle fresh)
                    try:
                        auth_channels = await run_in_thread(self._provider.fetch_channels, token)
                        matched_ch = next(
                            (c for c in auth_channels if c["channel_id"] == yt_channel_id),
                            None,
                        )
                        if matched_ch:
                            ch_sub_count = matched_ch.get("subscriber_count")
                            ch_lifetime_views = matched_ch.get("view_count")
                            ch_lifetime_videos = matched_ch.get("video_count")
                            ch_summary = {
                                **ch_summary,
                                "channel_title": matched_ch.get("title") or ch_summary.get("channel_title"),
                                "custom_url": matched_ch.get("custom_url") or ch_summary.get("custom_url"),
                                "thumbnail_url": matched_ch.get("thumbnail_url") or ch_summary.get("thumbnail_url"),
                            }
                            if refresh_channels:
                                await self.repo.mark_channel_verified(
                                    self.db,
                                    acc_id,
                                    channel_title=matched_ch.get("title"),
                                    custom_url=matched_ch.get("custom_url"),
                                    thumbnail_url=matched_ch.get("thumbnail_url"),
                                )
                    except Exception:
                        pass

                    vids = by_account.get(acc_id, [])
                    if vids:
                        fetch_details_fn = getattr(
                            self._provider,
                            "fetch_video_statistics_details",
                            self._provider.fetch_video_statistics,
                        )
                        fetched = await run_in_thread(fetch_details_fn, token, vids)
                        if isinstance(fetched, dict):
                            for k, v in fetched.items():
                                if isinstance(v, dict):
                                    live_stats[k] = v
                                else:
                                    live_stats[k] = {
                                        "views": getattr(v, "views", 0) or 0,
                                        "likes": getattr(v, "likes", 0) or 0,
                                        "comments": getattr(v, "comments", 0) or 0,
                                    }
                        checked_accounts.add(acc_id)

                    if not scope_ok:
                        ch_error = "Missing yt-analytics.readonly OAuth scope; reconnect channel to grant Analytics permission."
                    else:
                        report = await run_in_thread(
                            self._provider.fetch_youtube_analytics_report,
                            token,
                            channel_id=yt_channel_id or None,
                            days=days,
                        )
                        if report.get("available"):
                            ch_report_available = True
                            ch_daily_rows = report.get("rows") or []
                            for row in ch_daily_rows:
                                ch_report_views += int(row.get("views") or 0)
                                if row.get("engaged_views") is not None:
                                    ch_has_engaged = True
                                    ch_engaged_views += int(row["engaged_views"])
                                ch_watch_minutes += float(row.get("watch_minutes") or 0)
                                ch_likes += int(row.get("likes") or 0)
                                ch_comments += int(row.get("comments") or 0)
                                ch_shares += int(row.get("shares") or 0)
                                ch_subs_gained += int(row.get("subscribers_gained") or 0)
                                ch_subs_lost += int(row.get("subscribers_lost") or 0)
                                if row.get("avg_view_percentage"):
                                    ch_avg_pct_vals.append(float(row["avg_view_percentage"]))
                                if row.get("avg_duration_seconds"):
                                    ch_avg_dur_vals.append(float(row["avg_duration_seconds"]))

                            breakdowns = await run_in_thread(
                                self._provider.fetch_youtube_analytics_breakdowns,
                                token,
                                channel_id=yt_channel_id or None,
                                days=days,
                            )
                            if matches_filter:
                                for d in breakdowns.get("devices") or []:
                                    cur = device_map.setdefault(
                                        d["device"], {"device": d["device"], "views": 0, "watch_minutes": 0.0}
                                    )
                                    cur["views"] += int(d["views"])
                                    cur["watch_minutes"] += float(d["watch_minutes"])
                                for demo in breakdowns.get("demographics") or []:
                                    key = (demo["age_group"], demo["gender"])
                                    weight = max(1.0, float(ch_report_views or 1))
                                    age_gender_map[key] = age_gender_map.get(key, 0.0) + float(demo["viewer_percentage"]) * weight
                                    age_gender_weight[key] = age_gender_weight.get(key, 0.0) + weight
                                for ts in breakdowns.get("traffic_sources") or []:
                                    cur = traffic_map.setdefault(
                                        ts["source"], {"source": ts["source"], "views": 0, "watch_minutes": 0.0}
                                    )
                                    cur["views"] += int(ts["views"])
                                    cur["watch_minutes"] += float(ts["watch_minutes"])
                                for loc in breakdowns.get("playback_locations") or []:
                                    cur = location_map.setdefault(
                                        loc["location"], {"location": loc["location"], "views": 0, "watch_minutes": 0.0}
                                    )
                                    cur["views"] += int(loc["views"])
                                    cur["watch_minutes"] += float(loc["watch_minutes"])
                                for geo in breakdowns.get("countries") or []:
                                    cur = country_map.setdefault(
                                        geo["country"],
                                        {
                                            "country": geo["country"],
                                            "views": 0,
                                            "watch_minutes": 0.0,
                                            "_pct_weighted": 0.0,
                                            "_pct_weight": 0.0,
                                        },
                                    )
                                    g_views = int(geo["views"])
                                    cur["views"] += g_views
                                    cur["watch_minutes"] += float(geo["watch_minutes"])
                                    if geo.get("avg_view_percentage") is not None:
                                        w = max(1.0, float(g_views or 1))
                                        cur["_pct_weighted"] += float(geo["avg_view_percentage"]) * w
                                        cur["_pct_weight"] += w
                            for vid, vm in (breakdowns.get("video_metrics") or {}).items():
                                video_analytics_map[vid] = vm
                                if matches_filter:
                                    channel_top_videos.append(
                                        {
                                            "youtube_video_id": vid,
                                            "social_account_id": acc_id,
                                            "channel_id": yt_channel_id,
                                            "channel_title": ch_summary.get("channel_title"),
                                            "token": token,
                                            "metrics": vm,
                                        }
                                    )
                        else:
                            ch_error = report.get("error") or f"YouTube Analytics API returned status {report.get('status_code')}"
                except Exception as exc:  # noqa: BLE001
                    ch_error = str(exc)
            else:
                ch_error = "Channel is not connected."

            if matches_filter and ch_report_available:
                analytics_available = True
                for row in ch_daily_rows:
                    d = row["date"]
                    cur = daily_map.setdefault(
                        d,
                        {
                            "date": d,
                            "views": 0,
                            "engaged_views": 0,
                            "watch_minutes": 0.0,
                            "likes": 0,
                            "comments": 0,
                            "shares": 0,
                            "subscribers_gained": 0,
                            "subscribers_lost": 0,
                            "_has_engaged": False,
                            "_pct_weighted": 0.0,
                            "_pct_weight": 0.0,
                        },
                    )
                    row_views = int(row["views"])
                    cur["views"] += row_views
                    if row.get("engaged_views") is not None:
                        cur["_has_engaged"] = True
                        cur["engaged_views"] += int(row["engaged_views"])
                    if row.get("avg_view_percentage") is not None:
                        w = max(1.0, float(row_views or 1))
                        cur["_pct_weighted"] += float(row["avg_view_percentage"]) * w
                        cur["_pct_weight"] += w
                    cur["watch_minutes"] += float(row["watch_minutes"])
                    cur["likes"] += int(row["likes"])
                    cur["comments"] += int(row["comments"])
                    cur["shares"] += int(row.get("shares") or 0)
                    cur["subscribers_gained"] += int(row.get("subscribers_gained") or 0)
                    cur["subscribers_lost"] += int(row.get("subscribers_lost") or 0)
            elif matches_filter and ch_error:
                analytics_errors.append(
                    f"{ch_summary.get('channel_title') or yt_channel_id}: {ch_error}"
                )

            # Published uploads on this channel
            ch_published = [i for i in published if str(i.get("social_account_id") or "") == acc_id]
            ch_vid_views = sum(int((live_stats.get(str(i["youtube_video_id"])) or {}).get("views") or 0) for i in ch_published)
            ch_vid_likes = sum(int((live_stats.get(str(i["youtube_video_id"])) or {}).get("likes") or 0) for i in ch_published)
            ch_vid_comments = sum(int((live_stats.get(str(i["youtube_video_id"])) or {}).get("comments") or 0) for i in ch_published)
            effective_views = ch_report_views if ch_report_available else ch_vid_views
            effective_likes = ch_likes if ch_report_available else ch_vid_likes
            effective_comments = ch_comments if ch_report_available else ch_vid_comments
            ch_eng_rate = round(((effective_likes + effective_comments + ch_shares) / effective_views * 100.0), 2) if effective_views > 0 else 0.0
            ch_engaged_rate = round((ch_engaged_views / ch_report_views * 100.0), 1) if ch_has_engaged and ch_report_views > 0 else None

            per_channel_summaries.append(
                {
                    "id": acc_id,
                    "channel_id": yt_channel_id,
                    "channel_title": ch_summary.get("channel_title"),
                    "custom_url": ch_summary.get("custom_url"),
                    "thumbnail_url": ch_summary.get("thumbnail_url"),
                    "status": ch_summary.get("status"),
                    "has_analytics_scope": scope_ok,
                    "analytics_available": ch_report_available,
                    "analytics_error": ch_error,
                    "subscriber_count": ch_sub_count,
                    "channel_total_views": ch_lifetime_views,
                    "channel_total_videos": ch_lifetime_videos,
                    "videos": len(ch_published),
                    "views": effective_views,
                    "engaged_views": ch_engaged_views if ch_has_engaged else None,
                    "engaged_view_rate": ch_engaged_rate,
                    "swipe_away_proxy_rate": round(max(0.0, 100.0 - ch_engaged_rate), 1) if ch_engaged_rate is not None else None,
                    "watch_minutes": round(ch_watch_minutes, 1),
                    "avg_duration_seconds": round(sum(ch_avg_dur_vals) / len(ch_avg_dur_vals), 1) if ch_avg_dur_vals else 0.0,
                    "avg_view_percentage": round(sum(ch_avg_pct_vals) / len(ch_avg_pct_vals), 1) if ch_avg_pct_vals else None,
                    "likes": effective_likes,
                    "comments": effective_comments,
                    "shares": ch_shares,
                    "subscribers_gained": ch_subs_gained,
                    "subscribers_lost": ch_subs_lost,
                    "net_subscribers": ch_subs_gained - ch_subs_lost,
                    "engagement_rate": ch_eng_rate,
                }
            )

        videos: List[Dict[str, Any]] = []
        cat_stats: Dict[str, Dict[str, Any]] = {}
        filtered_published = [
            i for i in published
            if not channel_id or channel_id in {str(i.get("social_account_id") or ""), str(i.get("expected_channel_id") or "")}
        ]
        for item in filtered_published:
            vid = str(item["youtube_video_id"])
            acc_id = str(item.get("social_account_id") or "")
            st = live_stats.get(vid, {})
            vm = video_analytics_map.get(vid, {})
            deleted_on_youtube = acc_id in checked_accounts and vid not in live_stats
            views = int(st.get("views") or vm.get("views") or 0)
            likes = int(st.get("likes") or vm.get("likes") or 0)
            comments = int(st.get("comments") or vm.get("comments") or 0)
            shares = int(vm.get("shares") or 0)
            eng_rate = round(((likes + comments) / views * 100.0), 2) if views > 0 else 0.0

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
                "social_account_id": acc_id,
                "channel_id": item.get("expected_channel_id"),
                "title": st.get("title") or item.get("title"),
                "description": st.get("description") if st.get("description") is not None else item.get("description"),
                "channel_title": (item.get("channel") or {}).get("title"),
                "published_at": item.get("published_at"),
                "language": item.get("language"),
                "category_name": cat_name,
                "views": views,
                "engaged_views": vm.get("engaged_views"),
                "engaged_view_rate": vm.get("engaged_view_rate"),
                "swipe_away_proxy_rate": vm.get("swipe_away_proxy_rate"),
                "watch_minutes": vm.get("watch_minutes", 0.0),
                "avg_duration_seconds": vm.get("avg_duration_seconds"),
                "avg_view_percentage": vm.get("avg_view_percentage"),
                "likes": likes,
                "comments": comments,
                "shares": shares,
                "engagement_rate": eng_rate,
                "deleted_on_youtube": deleted_on_youtube,
            })

        # Enrich with top YouTube Analytics videos for matching channels if not already in Studio history
        seen_video_ids = {v["youtube_video_id"] for v in videos}
        missing_entries = [e for e in channel_top_videos if e["youtube_video_id"] not in seen_video_ids]
        if missing_entries:
            by_tok: Dict[str, List[str]] = {}
            for entry in missing_entries[:25]:
                by_tok.setdefault(entry["token"], []).append(entry["youtube_video_id"])
            for tok, vids in by_tok.items():
                try:
                    fetched_meta = await run_in_thread(self._provider.fetch_video_statistics_details, tok, vids)
                    live_stats.update(fetched_meta)
                except Exception:  # noqa: BLE001
                    pass
            for entry in missing_entries[:25]:
                vid = entry["youtube_video_id"]
                if vid in seen_video_ids:
                    continue
                seen_video_ids.add(vid)
                st = live_stats.get(vid, {})
                vm = entry["metrics"]
                views = int(vm.get("views") or st.get("views") or 0)
                likes = int(vm.get("likes") or st.get("likes") or 0)
                comments = int(vm.get("comments") or st.get("comments") or 0)
                shares = int(vm.get("shares") or 0)
                eng_rate = round(((likes + comments) / views * 100.0), 2) if views > 0 else 0.0
                videos.append({
                    "id": f"yt-{vid}",
                    "youtube_video_id": vid,
                    "youtube_video_url": f"https://www.youtube.com/watch?v={vid}",
                    "social_account_id": entry["social_account_id"],
                    "channel_id": entry["channel_id"],
                    "title": st.get("title") or f"YouTube Video ({vid})",
                    "description": st.get("description"),
                    "channel_title": entry["channel_title"],
                    "published_at": st.get("published_at"),
                    "language": None,
                    "category_name": None,
                    "views": views,
                    "engaged_views": vm.get("engaged_views"),
                    "engaged_view_rate": vm.get("engaged_view_rate"),
                    "swipe_away_proxy_rate": vm.get("swipe_away_proxy_rate"),
                    "watch_minutes": vm.get("watch_minutes", 0.0),
                    "avg_duration_seconds": vm.get("avg_duration_seconds"),
                    "avg_view_percentage": vm.get("avg_view_percentage"),
                    "likes": likes,
                    "comments": comments,
                    "shares": shares,
                    "engagement_rate": eng_rate,
                    "deleted_on_youtube": False,
                })
        videos.sort(key=lambda v: int(v.get("views") or 0), reverse=True)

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

        daily = []
        for row in sorted(daily_map.values(), key=lambda r: r["date"]):
            has_eng = row.pop("_has_engaged", False)
            pct_weighted = row.pop("_pct_weighted", 0.0)
            pct_weight = row.pop("_pct_weight", 0.0)
            if not has_eng:
                row["engaged_views"] = None
                row["engaged_view_rate"] = None
                row["swipe_away_proxy_rate"] = None
            else:
                v_cnt = int(row.get("views") or 0)
                if v_cnt > 0:
                    e_rate = round((int(row.get("engaged_views") or 0) / v_cnt) * 100.0, 1)
                    row["engaged_view_rate"] = e_rate
                    row["swipe_away_proxy_rate"] = round(max(0.0, 100.0 - e_rate), 1)
                else:
                    row["engaged_view_rate"] = None
                    row["swipe_away_proxy_rate"] = None
            row["avg_view_percentage"] = round(pct_weighted / pct_weight, 1) if pct_weight > 0 else None
            row["watch_minutes"] = round(float(row["watch_minutes"]), 1)
            daily.append(row)

        matching_channels = [
            c for c in per_channel_summaries
            if not channel_id or channel_id in {c["id"], c["channel_id"]}
        ]
        total_views = sum(c["views"] for c in matching_channels) if analytics_available else sum(v["views"] for v in videos)
        total_likes = sum(c["likes"] for c in matching_channels) if analytics_available else sum(v["likes"] for v in videos)
        total_comments = sum(c["comments"] for c in matching_channels) if analytics_available else sum(v["comments"] for v in videos)
        total_shares = sum(c["shares"] for c in matching_channels)
        total_watch_minutes = round(sum(c["watch_minutes"] for c in matching_channels), 1)
        total_subs_gained = sum(c["subscribers_gained"] for c in matching_channels)
        total_subs_lost = sum(c["subscribers_lost"] for c in matching_channels)
        engaged_channels = [c for c in matching_channels if c.get("engaged_views") is not None]
        total_engaged = sum(int(c["engaged_views"] or 0) for c in engaged_channels) if engaged_channels else None
        engaged_base_views = sum(c["views"] for c in engaged_channels)
        overall_engaged_rate = (
            round((total_engaged / engaged_base_views) * 100.0, 1)
            if total_engaged is not None and engaged_base_views > 0
            else None
        )
        pct_vals = [float(c["avg_view_percentage"]) for c in matching_channels if c.get("avg_view_percentage") is not None]
        dur_vals = [float(c["avg_duration_seconds"]) for c in matching_channels if c.get("avg_duration_seconds")]
        total_channel_subs = sum(int(c["subscriber_count"] or 0) for c in matching_channels if c.get("subscriber_count") is not None)
        has_channel_subs = any(c.get("subscriber_count") is not None for c in matching_channels)

        devices_out = sorted(
            [{**d, "watch_minutes": round(d["watch_minutes"], 1)} for d in device_map.values()],
            key=lambda x: x["views"],
            reverse=True,
        )
        demographics_out = sorted(
            [
                {
                    "age_group": age,
                    "gender": gender,
                    "viewer_percentage": round(val / max(1.0, age_gender_weight[(age, gender)]), 1),
                }
                for (age, gender), val in age_gender_map.items()
            ],
            key=lambda x: (x["age_group"], x["gender"]),
        )
        traffic_out = sorted(
            [{**t_item, "watch_minutes": round(t_item["watch_minutes"], 1)} for t_item in traffic_map.values()],
            key=lambda x: x["views"],
            reverse=True,
        )
        locations_out = sorted(
            [{**loc_item, "watch_minutes": round(loc_item["watch_minutes"], 1)} for loc_item in location_map.values()],
            key=lambda x: x["views"],
            reverse=True,
        )
        countries_out = sorted(
            [
                {
                    "country": c_item["country"],
                    "views": c_item["views"],
                    "watch_minutes": round(c_item["watch_minutes"], 1),
                    "avg_view_percentage": round(c_item["_pct_weighted"] / c_item["_pct_weight"], 1)
                    if c_item["_pct_weight"] > 0
                    else None,
                }
                for c_item in country_map.values()
            ],
            key=lambda x: x["views"],
            reverse=True,
        )

        return {
            "channels": per_channel_summaries,
            "videos": videos,
            "by_category": by_category,
            "daily": daily,
            "breakdowns": {
                "devices": devices_out,
                "demographics": demographics_out,
                "traffic_sources": traffic_out,
                "playback_locations": locations_out,
                "countries": countries_out,
            },
            "analytics_api_available": analytics_available,
            "analytics_errors": analytics_errors,
            "totals": {
                "channels_count": len(matching_channels),
                "channel_subscribers": total_channel_subs if has_channel_subs else None,
                "videos": len(videos),
                "views": total_views,
                "engaged_views": total_engaged,
                "engaged_view_rate": overall_engaged_rate,
                "swipe_away_proxy_rate": round(max(0.0, 100.0 - overall_engaged_rate), 1)
                if overall_engaged_rate is not None
                else None,
                "likes": total_likes,
                "comments": total_comments,
                "shares": total_shares,
                "watch_minutes": total_watch_minutes,
                "avg_duration_seconds": round(sum(dur_vals) / len(dur_vals), 1) if dur_vals else 0.0,
                "avg_view_percentage": round(sum(pct_vals) / len(pct_vals), 1) if pct_vals else None,
                "subscribers_gained": total_subs_gained,
                "subscribers_lost": total_subs_lost,
                "net_subscribers": total_subs_gained - total_subs_lost,
                "engagement_rate": round(((total_likes + total_comments + total_shares) / total_views * 100.0), 2) if total_views > 0 else 0.0,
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
            # Zesty 983 publishes exclusively to Entertainment. Match on the
            # verified channel ID only — never infer from a similar channel name.
            if (
                self.config.zesty_983_channel_id
                and str(account_id) == self.config.zesty_983_channel_id
            ):
                ch_cat_id = "24"
                ch_cat_name = "Entertainment"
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
            ch_paid_promotion = _optional_tri_state(
                cfg_in["paid_promotion"]
                if "paid_promotion" in cfg_in
                else prefs.get("default_paid_promotion"),
                "paid_promotion",
            )
            ch_synthetic_media = _optional_tri_state(
                cfg_in["contains_synthetic_media"]
                if "contains_synthetic_media" in cfg_in
                else prefs.get("default_contains_synthetic_media"),
                "contains_synthetic_media",
            )
            ch_made_for_kids = _optional_tri_state(
                cfg_in["made_for_kids"]
                if "made_for_kids" in cfg_in
                else prefs.get("default_made_for_kids"),
                "made_for_kids",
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
                existing_times: List[datetime] = []
                list_sched_fn = getattr(self.repo, "list_channel_scheduled_times", None)
                if callable(list_sched_fn):
                    try:
                        existing_times = await list_sched_fn(self.db, account_id)
                    except Exception:  # noqa: BLE001
                        existing_times = []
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
                        existing_scheduled_utc=existing_times,
                    )
                except ValueError as exc:
                    raise YouTubePublishingError(
                        f"{channel['channel_title']}: {exc}"
                    ) from exc
                slots = computed
                distinct_days = len({local_dt.date() for _, local_dt in slots})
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
                    "spans_days": distinct_days,
                    **(
                        {
                            "schedule_note": (
                                f"At {interval_minutes} min intervals within {window_start}–{window_end}, "
                                f"{len(entries)} videos are spread across {distinct_days} days."
                            )
                        }
                        if sched_mode == "daily_window" and distinct_days > 1
                        else {}
                    ),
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
                item_paid_promotion = (
                    _optional_tri_state(entry["paid_promotion"], "paid_promotion")
                    if "paid_promotion" in entry
                    else ch_paid_promotion
                )
                item_synthetic_media = (
                    _optional_tri_state(
                        entry["contains_synthetic_media"], "contains_synthetic_media"
                    )
                    if "contains_synthetic_media" in entry
                    else ch_synthetic_media
                )
                item_made_for_kids = (
                    _optional_tri_state(entry["made_for_kids"], "made_for_kids")
                    if "made_for_kids" in entry
                    else ch_made_for_kids
                )

                disclosure_warnings: List[str] = []
                if item_paid_promotion is None:
                    disclosure_warnings.append(
                        "Paid product placement disclosure is Not decided."
                    )
                if item_synthetic_media is None:
                    disclosure_warnings.append(
                        "Altered or synthetic media disclosure is Not decided (review YouTube policy before confirming)."
                    )
                if item_made_for_kids is None:
                    disclosure_warnings.append(
                        "Audience setting (Made for Kids) is Not decided."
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
                        "paid_promotion": item_paid_promotion,
                        "contains_synthetic_media": item_synthetic_media,
                        "made_for_kids": item_made_for_kids,
                        "disclosure_warnings": disclosure_warnings,
                        "caption_permission_warning": (
                            f"Channel '{channel['channel_title']}' does not have YouTube Captions permission (youtube.force-ssl) yet; video upload will succeed cleanly while CC track upload requires granting caption permission."
                            if subtitle_content and not channel.get("has_caption_scope")
                            else None
                        ),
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

        unanswered_synthetic_count = sum(
            1 for item in planned_items if item.get("contains_synthetic_media") is None
        )
        unanswered_paid_count = sum(
            1 for item in planned_items if item.get("paid_promotion") is None
        )
        unanswered_kids_count = sum(
            1 for item in planned_items if item.get("made_for_kids") is None
        )
        caption_permission_needed_channels = sorted(
            {
                item["channel_title"]
                for item in planned_items
                if item.get("caption_permission_warning") and item.get("channel_title")
            }
        )
        batch_warnings: List[str] = []
        if unanswered_synthetic_count:
            batch_warnings.append(
                f"{unanswered_synthetic_count} item(s) have an unanswered altered or synthetic media disclosure. Clips-Cast-YT never guesses legal disclosures automatically; review and set Yes/No before publishing if applicable under YouTube rules."
            )
        if unanswered_paid_count:
            batch_warnings.append(
                f"{unanswered_paid_count} item(s) have Paid Product Placement set to Not decided."
            )
        if unanswered_kids_count:
            batch_warnings.append(
                f"{unanswered_kids_count} item(s) have Audience (Made for Kids) set to Not decided."
            )
        if caption_permission_needed_channels:
            batch_warnings.append(
                "YouTube subtitle/CC upload requested for channel(s) without caption scope: "
                + ", ".join(caption_permission_needed_channels)
                + ". Burned-in captions and video uploads work normally; grant caption permission on the channel to upload separate CC tracks."
            )

        quota = await self.get_quota_status()
        needed = len(planned_items)
        projected_total = quota["uploads_today"] + quota["pending_uploads"] + needed
        quota_warning = None
        if projected_total > quota["daily_upload_limit"]:
            quota_warning = (
                f"This batch adds {needed} individual YouTube uploads ({quota['uploads_today']} used today, "
                f"{quota['pending_uploads']} pending) against the configured project estimate of "
                f"{quota['daily_upload_limit']} uploads/day. Excess uploads may hit Google project daily quota until reset."
            )

        return {
            "name": batch_name,
            "timezone": batch_tz_name,
            "channel_configs": resolved_channel_configs,
            "items": planned_items,
            "warnings": batch_warnings,
            "disclosure_summary": {
                "unanswered_paid_promotion": unanswered_paid_count,
                "unanswered_contains_synthetic_media": unanswered_synthetic_count,
                "unanswered_made_for_kids": unanswered_kids_count,
                "caption_permission_needed_channels": caption_permission_needed_channels,
            },
            "quota_estimate": {
                "uploads_requested": needed,
                "uploads_today": quota["uploads_today"],
                "pending_uploads": quota["pending_uploads"],
                "remaining_uploads": quota["remaining_uploads"],
                "daily_upload_limit": quota["daily_upload_limit"],
                "quota_source": quota.get("quota_source") or "app_tracked_estimate",
                "is_estimate": True,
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
            "warnings": plan.get("warnings") or [],
            "disclosure_summary": plan.get("disclosure_summary") or {},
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
        batch["warnings"] = plan.get("warnings") or []
        batch["disclosure_summary"] = plan.get("disclosure_summary") or {}
        if payload.get("confirm") is True:
            confirmed_batch = await self.confirm_batch(user_id, batch_id, team_id=team_id)
            confirmed_batch["quota_estimate"] = plan["quota_estimate"]
            confirmed_batch["warnings"] = plan.get("warnings") or []
            confirmed_batch["disclosure_summary"] = plan.get("disclosure_summary") or {}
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
        draft_items = [
            item for item in batch["items"]
            if item["status"] == "draft" and not item.get("held")
        ]
        if not draft_items:
            raise YouTubePublishingError(
                "This draft batch has no schedulable items left. Held items cannot be scheduled."
            )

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
        next_paid_promotion = (
            _optional_tri_state(payload.get("paid_promotion"), "paid_promotion")
            if "paid_promotion" in payload
            else item.get("paid_promotion")
        )
        next_synthetic_media = (
            _optional_tri_state(
                payload.get("contains_synthetic_media"), "contains_synthetic_media"
            )
            if "contains_synthetic_media" in payload
            else item.get("contains_synthetic_media")
        )
        next_made_for_kids = (
            _optional_tri_state(payload.get("made_for_kids"), "made_for_kids")
            if "made_for_kids" in payload
            else item.get("made_for_kids")
        )
        next_held = (
            _optional_bool(payload.get("held"))
            if "held" in payload
            else item.get("held")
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
                "paid_promotion": next_paid_promotion,
                "contains_synthetic_media": next_synthetic_media,
                "made_for_kids": next_made_for_kids,
                "held": next_held,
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

    async def upload_caption(
        self,
        user_id: str,
        item_id: str,
        body: Dict[str, Any],
        *,
        team_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Upload captions/subtitles to a published YouTube video via captions.insert."""
        item = await self.repo.get_item(
            self.db, item_id, user_id=user_id, team_id=team_id
        )
        if not item:
            raise YouTubePublishingError("Publication item not found.", status_code=404)
        youtube_video_id = item.get("youtube_video_id")
        if not youtube_video_id:
            raise YouTubePublishingError("This item has no published YouTube video yet.", status_code=400)
        if item["status"] not in {"published", "scheduled"}:
            raise YouTubePublishingError(
                f"Captions can only be uploaded to published or scheduled videos (status is '{item['status']}').",
                status_code=400,
            )
        social_account_id = item.get("social_account_id")
        if not social_account_id:
            raise YouTubePublishingError("This item's YouTube channel was disconnected.")
        channel = await self.repo.get_channel(
            self.db, user_id, social_account_id, team_id=team_id
        )
        if not channel or channel.get("revoked_at"):
            raise YouTubePublishingError("The YouTube channel for this item is disconnected.")
        if not has_caption_scope(channel.get("scopes")):
            raise YouTubePublishingError(
                "This channel lacks YouTube caption permission (youtube.force-ssl). "
                "Reconnect the channel and grant caption scope to upload subtitles.",
                status_code=403,
            )
        if channel.get("status") != "active":
            raise YouTubePublishingError(
                f"Reconnect channel '{channel['channel_title']}' before uploading captions."
            )
        token = await self._get_valid_access_token(channel)
        subtitle_content = body.get("subtitle_content") or body.get("content")
        if not subtitle_content:
            raise YouTubePublishingError("subtitle_content is required (SRT or VTT text).", status_code=400)
        language = body.get("subtitle_language") or body.get("language") or "en"
        name = body.get("subtitle_name") or body.get("name") or "Subtitles"
        is_draft = bool(body.get("is_draft", False))
        try:
            result = await run_in_thread(
                self._provider.upload_caption,
                token,
                video_id=str(youtube_video_id),
                subtitle_content=str(subtitle_content),
                language=language,
                name=name,
                is_draft=is_draft,
            )
        except SocialProviderError as exc:
            raise YouTubePublishingError(str(exc), status_code=400) from exc
        # Persist caption metadata on the item
        patch: Dict[str, Any] = {
            "subtitle_content": str(subtitle_content),
            "subtitle_language": language,
            "subtitle_name": name,
        }
        await self.repo.update_item_caption_fields(self.db, item_id, patch, team_id=team_id)
        return {
            "item_id": item_id,
            "youtube_video_id": str(youtube_video_id),
            "caption": result,
            "language": language,
            "name": name,
        }

    async def list_captions(
        self,
        user_id: str,
        item_id: str,
        *,
        team_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        """List existing caption tracks for a YouTube video."""
        item = await self.repo.get_item(
            self.db, item_id, user_id=user_id, team_id=team_id
        )
        if not item:
            raise YouTubePublishingError("Publication item not found.", status_code=404)
        youtube_video_id = item.get("youtube_video_id")
        if not youtube_video_id:
            return {"captions": [], "message": "No published YouTube video yet."}
        social_account_id = item.get("social_account_id")
        if not social_account_id:
            raise YouTubePublishingError("This item's YouTube channel was disconnected.")
        channel = await self.repo.get_channel(
            self.db, user_id, social_account_id, team_id=team_id
        )
        if not channel or channel.get("revoked_at"):
            raise YouTubePublishingError("The YouTube channel for this item is disconnected.")
        if not has_caption_scope(channel.get("scopes")):
            return {"captions": [], "message": "Caption permission not granted on this channel."}
        if channel.get("status") != "active":
            return {"captions": [], "message": "Channel not active."}
        token = await self._get_valid_access_token(channel)
        try:
            captions = await run_in_thread(
                self._provider.list_captions, token, str(youtube_video_id)
            )
        except SocialProviderError as exc:
            raise YouTubePublishingError(str(exc), status_code=400) from exc
        return {
            "item_id": item_id,
            "youtube_video_id": str(youtube_video_id),
            "captions": captions,
        }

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
                        paid_promotion=item.get("paid_promotion"),
                        contains_synthetic_media=item.get("contains_synthetic_media"),
                        made_for_kids=item.get("made_for_kids"),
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
    async def _sync_item_statuses(self, sync_items: List[Dict[str, Any]]) -> int:
        """Read-only YouTube status refresh for uploaded/processing/due scheduled items."""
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
        return promoted

    async def reconcile_history(
        self, user_id: str, *, team_id: Optional[str] = None
    ) -> Dict[str, int]:
        """Lightweight reconciliation when Publishing History is opened.

        Scoped to the caller's publications. It never enqueues uploads or
        deletes records; it only sweeps stale uploads and refreshes YouTube
        status for active uploaded/processing/due scheduled items.
        """
        stale_swept = await self.repo.fail_stale_uploading_items(
            self.db,
            older_than_seconds=STALE_UPLOADING_SECONDS,
            user_id=user_id,
            team_id=team_id,
        )
        sync_items = await self.repo.list_items_for_status_sync(
            self.db,
            limit=50,
            user_id=user_id,
            team_id=team_id,
        )
        promoted = await self._sync_item_statuses(sync_items)
        return {
            "stale_swept": len(stale_swept),
            "checked": len(sync_items),
            "promoted": promoted,
        }

    async def sync_active_publications(self) -> Dict[str, int]:
        stale_swept = await self.repo.fail_stale_uploading_items(
            self.db, older_than_seconds=STALE_UPLOADING_SECONDS
        )
        due_retries = await self.repo.list_due_retry_items(self.db, limit=50)
        for item in due_retries:
            await self._enqueue_upload(item["id"], attempt=item["attempt_count"])

        sync_items = await self.repo.list_items_for_status_sync(self.db, limit=100)
        promoted = await self._sync_item_statuses(sync_items)

        return {
            "stale_swept": len(stale_swept),
            "retried_enqueued": len(due_retries),
            "promoted": promoted,
        }
