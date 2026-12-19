"""Clips-Cast-YT YouTube Publishing Center API routes.

Mounts under ``/api/integrations/youtube`` (including the exact OAuth
callback route ``/api/integrations/youtube/oauth/callback``).
"""

from __future__ import annotations

import logging
from typing import Any, Dict, Optional
from urllib.parse import urlencode

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import RedirectResponse
from sqlalchemy.ext.asyncio import AsyncSession

from ...auth_headers import AuthContext, resolve_auth_context
from ...config import get_config
from ...database import get_db
from ...observability import generate_trace_id, get_trace_id
from ...services.youtube_publisher_service import (
    YouTubePublisherService,
    YouTubePublishingError,
)

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/api/integrations/youtube", tags=["youtube-publishing"])


def _service(request: Request, db: AsyncSession) -> YouTubePublisherService:
    queue_adapter = getattr(request.app.state, "queue_adapter", None)
    return YouTubePublisherService(db, get_config(), queue_adapter=queue_adapter)


async def _auth(
    request: Request,
    db: AsyncSession,
    *,
    session_only: bool = False,
    require_team_manager: bool = False,
) -> AuthContext:
    ctx = await resolve_auth_context(
        request, db, get_config(), session_only=session_only
    )
    if require_team_manager and ctx.team_id and not ctx.is_team_manager:
        raise HTTPException(
            status_code=403,
            detail="Only team owners and admins can manage team YouTube channels.",
        )
    return ctx


async def _json_body(request: Request) -> Dict[str, Any]:
    try:
        payload = await request.json()
    except Exception:  # noqa: BLE001
        return {}
    return payload if isinstance(payload, dict) else {}


def _http_error(exc: YouTubePublishingError) -> HTTPException:
    return HTTPException(status_code=exc.status_code, detail=str(exc))


def _frontend_redirect(path: str, params: Dict[str, str]) -> RedirectResponse:
    cfg = get_config()
    safe_path = path if path.startswith("/") and not path.startswith("//") else "/publishing"
    sep = "&" if "?" in safe_path else "?"
    query = urlencode({k: v for k, v in params.items() if v})
    target = f"{cfg.app_base_url}{safe_path}{sep}{query}" if query else f"{cfg.app_base_url}{safe_path}"
    return RedirectResponse(url=target, status_code=302)


# ----------------------------------------------------------------------
# Integration status & OAuth 2.0 flow
# ----------------------------------------------------------------------
@router.get("/status")
async def integration_status(
    request: Request, db: AsyncSession = Depends(get_db)
):
    await _auth(request, db)
    return _service(request, db).get_integration_status()


@router.post("/oauth/start")
async def oauth_start(request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await _auth(request, db, session_only=True, require_team_manager=True)
    body = await _json_body(request)
    try:
        return await _service(request, db).start_oauth(
            ctx.user_id,
            team_id=ctx.team_id,
            return_to=body.get("return_to") if isinstance(body.get("return_to"), str) else None,
            mode=str(body.get("mode") or "connect"),
            target_account_id=(
                str(body["target_account_id"])
                if body.get("target_account_id")
                else None
            ),
            include_caption_scope=bool(body.get("include_caption_scope", False)),
        )
    except YouTubePublishingError as exc:
        raise _http_error(exc)


@router.get("/oauth/callback")
async def oauth_callback(
    request: Request,
    db: AsyncSession = Depends(get_db),
    code: Optional[str] = None,
    state: Optional[str] = None,
    error: Optional[str] = None,
    error_description: Optional[str] = None,
):
    """Official Google OAuth 2.0 authorization-code callback endpoint."""
    try:
        result = await _service(request, db).handle_oauth_callback(
            code=code,
            state=state,
            error=error,
            error_description=error_description,
        )
    except YouTubePublishingError as exc:
        return _frontend_redirect("/publishing", {"tab": "channels", "oauth_error": str(exc)})
    except Exception:  # noqa: BLE001
        trace_id = get_trace_id()
        if not trace_id or trace_id == "-":
            trace_id = getattr(request.state, "trace_id", None) or generate_trace_id()
        logger.exception("YouTube OAuth callback failed unexpectedly (trace_id=%s)", trace_id)
        return _frontend_redirect(
            "/publishing",
            {
                "tab": "channels",
                "oauth_error": f"YouTube connection failed due to a server error. Reference trace ID: {trace_id}",
            },
        )

    return_to = result.get("return_to") or "/publishing"
    if not result.get("ok"):
        return _frontend_redirect(
            return_to,
            {"tab": "channels", "oauth_error": str(result.get("error") or "OAuth failed")},
        )
    if result.get("pending_selection_id"):
        return _frontend_redirect(
            return_to,
            {"tab": "channels", "select_channel": str(result["pending_selection_id"])},
        )
    channel = result.get("channel") or {}
    caption_scope_param = ""
    if result.get("mode") == "caption_scope":
        caption_scope_param = "granted" if result.get("caption_scope_granted") else "missing"
    return _frontend_redirect(
        return_to,
        {
            "tab": "channels",
            "connected": "youtube",
            "channel_id": str(channel.get("channel_id") or ""),
            "channel_title": str(channel.get("channel_title") or ""),
            "caption_scope": caption_scope_param,
        },
    )


@router.get("/oauth/pending/{selection_id}")
async def get_pending_channel_selection(
    selection_id: str, request: Request, db: AsyncSession = Depends(get_db)
):
    ctx = await _auth(request, db, session_only=True, require_team_manager=True)
    try:
        return await _service(request, db).get_pending_selection(
            ctx.user_id, selection_id, team_id=ctx.team_id
        )
    except YouTubePublishingError as exc:
        raise _http_error(exc)


@router.post("/oauth/pending/{selection_id}/select")
async def complete_pending_channel_selection(
    selection_id: str, request: Request, db: AsyncSession = Depends(get_db)
):
    ctx = await _auth(request, db, session_only=True, require_team_manager=True)
    body = await _json_body(request)
    channel_ids = body.get("channel_ids")
    if isinstance(channel_ids, str):
        channel_ids = [channel_ids]
    if not isinstance(channel_ids, list):
        raise HTTPException(status_code=422, detail="channel_ids must be a list")
    try:
        connected = await _service(request, db).complete_pending_selection(
            ctx.user_id, selection_id, [str(cid) for cid in channel_ids], team_id=ctx.team_id
        )
    except YouTubePublishingError as exc:
        raise _http_error(exc)
    return {"channels": connected}


# ----------------------------------------------------------------------
# Multi-channel management & categories
# ----------------------------------------------------------------------
@router.get("/channels")
async def list_channels(request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await _auth(request, db)
    channels = await _service(request, db).list_channels(ctx.user_id, team_id=ctx.team_id)
    return {"channels": channels, "total": len(channels)}


@router.post("/channels/refresh")
async def refresh_channels(request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await _auth(request, db)
    channels = await _service(request, db).refresh_all_channels(ctx.user_id, team_id=ctx.team_id)
    return {"channels": channels, "total": len(channels)}


@router.post("/channels/{account_id}/verify")
async def verify_channel(
    account_id: str, request: Request, db: AsyncSession = Depends(get_db)
):
    ctx = await _auth(request, db)
    try:
        channel = await _service(request, db).verify_channel(
            ctx.user_id, account_id, team_id=ctx.team_id
        )
    except YouTubePublishingError as exc:
        raise _http_error(exc)
    return {"channel": channel}


@router.patch("/channels/{account_id}/preferences")
async def update_channel_preferences(
    account_id: str, request: Request, db: AsyncSession = Depends(get_db)
):
    ctx = await _auth(request, db)
    body = await _json_body(request)
    try:
        channel = await _service(request, db).update_channel_preferences(
            ctx.user_id, account_id, body, team_id=ctx.team_id
        )
    except YouTubePublishingError as exc:
        raise _http_error(exc)
    return {"channel": channel}


@router.delete("/channels/{account_id}")
async def disconnect_channel(
    account_id: str, request: Request, db: AsyncSession = Depends(get_db)
):
    ctx = await _auth(request, db, session_only=True, require_team_manager=True)
    removed = await _service(request, db).disconnect_channel(
        ctx.user_id, account_id, team_id=ctx.team_id
    )
    if not removed:
        raise HTTPException(status_code=404, detail="YouTube channel not found")
    return {"message": "YouTube channel disconnected"}


@router.get("/categories")
async def list_categories(
    request: Request,
    db: AsyncSession = Depends(get_db),
    regionCode: Optional[str] = None,
    refresh: bool = False,
):
    ctx = await _auth(request, db)
    try:
        return await _service(request, db).list_categories(
            ctx.user_id, region_code=regionCode, refresh=refresh, team_id=ctx.team_id
        )
    except YouTubePublishingError as exc:
        raise _http_error(exc)


# ----------------------------------------------------------------------
# Ready clips, quota & batch scheduling
# ----------------------------------------------------------------------
@router.get("/ready-clips")
async def list_ready_clips(
    request: Request,
    db: AsyncSession = Depends(get_db),
    task_id: Optional[str] = None,
    limit: int = 120,
):
    ctx = await _auth(request, db)
    clips = await _service(request, db).list_ready_clips(
        ctx.user_id, team_id=ctx.team_id, task_id=task_id, limit=limit
    )
    return {"clips": clips, "total": len(clips)}


@router.get("/quota")
async def get_quota(request: Request, db: AsyncSession = Depends(get_db)):
    await _auth(request, db)
    return await _service(request, db).get_quota_status()


@router.get("/analytics")
async def get_youtube_analytics(
    request: Request,
    db: AsyncSession = Depends(get_db),
    limit: int = 50,
    days: int = 30,
    channel_id: Optional[str] = None,
    refresh_channels: bool = False,
):
    ctx = await _auth(request, db)
    return await _service(request, db).get_uploaded_analytics(
        ctx.user_id,
        team_id=ctx.team_id,
        limit=limit,
        days=days,
        channel_id=channel_id,
        refresh_channels=refresh_channels,
    )


@router.get("/discover")
async def discover_trending_videos(
    request: Request,
    db: AsyncSession = Depends(get_db),
    regionCode: str = "IN",
    categoryId: Optional[str] = None,
    query: Optional[str] = None,
    limit: int = 12,
):
    ctx = await _auth(request, db)
    return await _service(request, db).discover_trending_videos(
        ctx.user_id,
        team_id=ctx.team_id,
        region_code=regionCode,
        category_id=categoryId,
        query=query,
        limit=limit,
    )


@router.post("/batches/preview")
async def preview_batch(request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await _auth(request, db)
    body = await _json_body(request)
    try:
        return await _service(request, db).preview_batch(
            ctx.user_id, body, team_id=ctx.team_id
        )
    except YouTubePublishingError as exc:
        raise _http_error(exc)


@router.post("/batches")
async def create_batch(request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await _auth(request, db)
    body = await _json_body(request)
    try:
        batch = await _service(request, db).create_batch(
            ctx.user_id, body, team_id=ctx.team_id
        )
    except YouTubePublishingError as exc:
        raise _http_error(exc)
    return {"batch": batch}


@router.get("/batches")
async def list_batches(
    request: Request, db: AsyncSession = Depends(get_db), limit: int = 30
):
    ctx = await _auth(request, db)
    batches = await _service(request, db).list_batches(
        ctx.user_id, team_id=ctx.team_id, limit=limit
    )
    return {"batches": batches, "total": len(batches)}


@router.get("/batches/{batch_id}")
async def get_batch(
    batch_id: str, request: Request, db: AsyncSession = Depends(get_db)
):
    ctx = await _auth(request, db)
    try:
        return {"batch": await _service(request, db).get_batch(ctx.user_id, batch_id, team_id=ctx.team_id)}
    except YouTubePublishingError as exc:
        raise _http_error(exc)


@router.post("/batches/{batch_id}/confirm")
async def confirm_batch(
    batch_id: str, request: Request, db: AsyncSession = Depends(get_db)
):
    ctx = await _auth(request, db)
    try:
        return {"batch": await _service(request, db).confirm_batch(ctx.user_id, batch_id, team_id=ctx.team_id)}
    except YouTubePublishingError as exc:
        raise _http_error(exc)


@router.post("/batches/{batch_id}/pause")
async def pause_batch(
    batch_id: str, request: Request, db: AsyncSession = Depends(get_db)
):
    ctx = await _auth(request, db)
    try:
        return {"batch": await _service(request, db).pause_batch(ctx.user_id, batch_id, team_id=ctx.team_id)}
    except YouTubePublishingError as exc:
        raise _http_error(exc)


@router.post("/batches/{batch_id}/resume")
async def resume_batch(
    batch_id: str, request: Request, db: AsyncSession = Depends(get_db)
):
    ctx = await _auth(request, db)
    try:
        return {"batch": await _service(request, db).resume_batch(ctx.user_id, batch_id, team_id=ctx.team_id)}
    except YouTubePublishingError as exc:
        raise _http_error(exc)


@router.post("/batches/{batch_id}/cancel")
async def cancel_batch(
    batch_id: str, request: Request, db: AsyncSession = Depends(get_db)
):
    ctx = await _auth(request, db)
    try:
        return {"batch": await _service(request, db).cancel_batch(ctx.user_id, batch_id, team_id=ctx.team_id)}
    except YouTubePublishingError as exc:
        raise _http_error(exc)


# ----------------------------------------------------------------------
# Publication items (Queue, Scheduled, History, Failed & Retry)
# ----------------------------------------------------------------------
@router.get("/items")
async def list_items(
    request: Request,
    db: AsyncSession = Depends(get_db),
    batch_id: Optional[str] = None,
    social_account_id: Optional[str] = None,
    status_group: Optional[str] = None,
    limit: int = 200,
):
    ctx = await _auth(request, db)
    items = await _service(request, db).list_items(
        ctx.user_id,
        team_id=ctx.team_id,
        batch_id=batch_id,
        social_account_id=social_account_id,
        status_group=status_group,
        limit=limit,
    )
    return {"items": items, "total": len(items)}


@router.post("/items/reconcile")
async def reconcile_items(
    request: Request, db: AsyncSession = Depends(get_db)
):
    """Lightweight status reconciliation triggered when History is opened."""
    ctx = await _auth(request, db)
    reconciliation = await _service(request, db).reconcile_history(
        ctx.user_id, team_id=ctx.team_id
    )
    return {"reconciliation": reconciliation}


@router.patch("/items/{item_id}")
async def update_item(
    item_id: str, request: Request, db: AsyncSession = Depends(get_db)
):
    ctx = await _auth(request, db)
    body = await _json_body(request)
    try:
        item = await _service(request, db).update_item(
            ctx.user_id, item_id, body, team_id=ctx.team_id
        )
    except YouTubePublishingError as exc:
        raise _http_error(exc)
    return {"item": item}


@router.delete("/items/{item_id}")
async def delete_item(
    item_id: str,
    request: Request,
    db: AsyncSession = Depends(get_db),
    delete_youtube: bool = False,
):
    ctx = await _auth(request, db)
    try:
        deleted = await _service(request, db).delete_item(
            ctx.user_id, item_id, team_id=ctx.team_id, delete_youtube=delete_youtube
        )
    except YouTubePublishingError as exc:
        raise _http_error(exc)
    if not deleted:
        raise HTTPException(status_code=404, detail="Publication item not found")
    return {"message": "Publication item removed"}


@router.post("/items/{item_id}/pause")
async def pause_item(
    item_id: str, request: Request, db: AsyncSession = Depends(get_db)
):
    ctx = await _auth(request, db)
    try:
        return {"item": await _service(request, db).pause_item(ctx.user_id, item_id, team_id=ctx.team_id)}
    except YouTubePublishingError as exc:
        raise _http_error(exc)


@router.post("/items/{item_id}/resume")
async def resume_item(
    item_id: str, request: Request, db: AsyncSession = Depends(get_db)
):
    ctx = await _auth(request, db)
    try:
        return {"item": await _service(request, db).resume_item(ctx.user_id, item_id, team_id=ctx.team_id)}
    except YouTubePublishingError as exc:
        raise _http_error(exc)


@router.post("/items/{item_id}/cancel")
async def cancel_item(
    item_id: str, request: Request, db: AsyncSession = Depends(get_db)
):
    ctx = await _auth(request, db)
    try:
        return {"item": await _service(request, db).cancel_item(ctx.user_id, item_id, team_id=ctx.team_id)}
    except YouTubePublishingError as exc:
        raise _http_error(exc)


@router.post("/items/{item_id}/retry")
async def retry_item(
    item_id: str, request: Request, db: AsyncSession = Depends(get_db)
):
    ctx = await _auth(request, db)
    try:
        return {"item": await _service(request, db).retry_item(ctx.user_id, item_id, team_id=ctx.team_id)}
    except YouTubePublishingError as exc:
        raise _http_error(exc)


# ----------------------------------------------------------------------
# Captions / Subtitles (YouTube Data API v3 captions.insert)
# ----------------------------------------------------------------------
@router.post("/items/{item_id}/captions")
async def upload_caption(
    item_id: str, request: Request, db: AsyncSession = Depends(get_db)
):
    """Upload a timed subtitle/caption track (.srt or .vtt) to a published YouTube video."""
    ctx = await _auth(request, db)
    body = await _json_body(request)
    try:
        return await _service(request, db).upload_caption(
            ctx.user_id, item_id, body, team_id=ctx.team_id
        )
    except YouTubePublishingError as exc:
        raise _http_error(exc)


@router.get("/items/{item_id}/captions")
async def list_captions(
    item_id: str, request: Request, db: AsyncSession = Depends(get_db)
):
    """List existing caption tracks for a YouTube video."""
    ctx = await _auth(request, db)
    try:
        return await _service(request, db).list_captions(
            ctx.user_id, item_id, team_id=ctx.team_id
        )
    except YouTubePublishingError as exc:
        raise _http_error(exc)
