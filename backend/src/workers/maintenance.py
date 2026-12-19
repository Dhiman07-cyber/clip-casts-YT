"""Light cron entrypoints for social, YouTube, live, and billing maintenance.

The cron worker imports these on startup, so this module only uses stdlib at
import time. Every database or service dependency is imported inside the
function that needs it; the video pipeline never loads in the scheduler.
"""

from __future__ import annotations

import logging
from typing import Any, Dict, Optional

logger = logging.getLogger(__name__)

UNLOCKS_PER_RUN = 50


async def _social_service(db):
    from ..runtime_settings import load_runtime_settings_cache
    from ..services.social_service import SocialService

    await load_runtime_settings_cache(db)
    return SocialService(db)


async def sync_youtube_publications(ctx: Dict[str, Any]) -> Dict[str, Any]:
    """Cron: sync processing/scheduled YouTube items and sweep stale uploads."""
    from ..database import AsyncSessionLocal
    from ..runtime_settings import load_runtime_settings_cache
    from ..services.youtube_publisher_service import YouTubePublisherService

    async with AsyncSessionLocal() as db:
        await load_runtime_settings_cache(db)
        return await YouTubePublisherService(db).sync_active_publications()


async def dispatch_scheduled_social_posts(ctx: Dict[str, Any]) -> Dict[str, Any]:
    """Cron: move due scheduled posts onto the publish queue."""
    from ..database import AsyncSessionLocal

    async with AsyncSessionLocal() as db:
        service = await _social_service(db)
        dispatched = await service.dispatch_scheduled_posts()
        resolved = await service.resolve_pending_posts()
        # Covers workers that crashed or were cancelled mid-upload.
        swept = await service.sweep_stale_publishing()
    return {
        "dispatched": len(dispatched),
        "pending_checked": resolved,
        "stale_failed": len(swept),
    }


async def advance_live_sessions(ctx: Dict[str, Any]) -> Dict[str, Any]:
    """Cron: add the next part to every continuous live session that is due (live_sessions.py)."""
    from ..live_sessions import advance_live_sessions as advance

    return await advance()


async def unlock_paid_previews(ctx: Dict[str, Any]) -> Dict[str, Any]:
    """Cron: unlock free previews whose owner asked to before checkout, once the plan is active.

    The page that came back from checkout usually does this first; this covers a closed tab, an
    App Store purchase finishing in the background, and a webhook that landed late.
    """
    from sqlalchemy import text

    from ..api.routes.tasks import unlock_requested_preview
    from ..database import AsyncSessionLocal
    from ..services.billing_service import grants_paid_access

    async with AsyncSessionLocal() as db:
        pending = (
            await db.execute(
                text(
                    """
                    SELECT t.id, u.plan, u.subscription_status, u.subscription_provider
                    FROM tasks t JOIN users u ON u.id = t.user_id
                    WHERE t.preview IS NOT NULL
                      AND t.preview ? 'unlock_requested_at'
                      AND NOT t.preview ? 'unlocked_at'
                      AND t.status = 'completed'
                      AND (t.preview->>'unlock_requested_at')::timestamptz > NOW() - INTERVAL '14 days'
                    ORDER BY (t.preview->>'unlock_requested_at')::timestamptz ASC
                    """
                )
            )
        ).fetchall()
        await db.commit()
    # Most people who ask never pay. Only owners with a plan are tried, oldest first, so a buyer is never
    # stuck behind a page of requests that will never unlock.
    rows = [
        row for row in pending
        if grants_paid_access(row.plan, row.subscription_status, row.subscription_provider)
    ][:UNLOCKS_PER_RUN]
    unlocked = 0
    for row in rows:
        async with AsyncSessionLocal() as db:
            try:
                if await unlock_requested_preview(db, str(row.id)):
                    unlocked += 1
            except Exception:  # noqa: BLE001 - one preview must not stop the others
                logger.exception("Could not unlock preview %s", row.id)
    return {"pending": len(pending), "checked": len(rows), "unlocked": unlocked}


async def refresh_social_metrics(ctx: Dict[str, Any]) -> Dict[str, Any]:
    """Cron: pull fresh audience metrics for recently published posts."""
    from ..database import AsyncSessionLocal
    from ..repositories.social_repository import SocialRepository

    async with AsyncSessionLocal() as db:
        service = await _social_service(db)
        refreshed = await service.refresh_due_metrics()
        purged = await SocialRepository.purge_expired_oauth_states(db)
    return {"refreshed": refreshed, "purged_oauth_states": purged}


async def enforce_youtube_data_retention(ctx: Dict[str, Any]) -> Dict[str, Any]:
    """Cron: refresh stored YouTube API data or delete it (docs/youtube-data-retention.md)."""
    from ..database import AsyncSessionLocal
    from ..services.youtube_data_retention import run_youtube_data_retention

    async with AsyncSessionLocal() as db:
        return await run_youtube_data_retention(db, social=await _social_service(db))
