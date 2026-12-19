"""System setup, preferences, storage reconciliation, and safe diagnostics endpoints."""

from __future__ import annotations

import logging
from typing import Any, Dict, Optional

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import BaseModel
from sqlalchemy.ext.asyncio import AsyncSession

from ...auth_headers import get_authenticated_user_id
from ...config import get_config
from ...database import get_db
from ...media_storage import MediaStorage
from ...services.preferences_service import (
    build_resource_summary,
    build_safe_diagnostics,
    build_setup_status,
    check_component_health,
    get_user_app_preferences,
    save_user_app_preferences,
)
from ...workers.media_cleanup import reconcile_storage_audit, summarize_storage_usage

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/api/system", tags=["system"])


class PreferencesUpdateRequest(BaseModel):
    preferences: Dict[str, Any] = {}
    setup_completed: Optional[bool] = None


def _optional_user_id(request: Request) -> Optional[str]:
    cfg = get_config()
    try:
        return get_authenticated_user_id(request, cfg)
    except HTTPException:
        return None


@router.get("/preferences")
async def read_system_preferences(
    request: Request,
    db: AsyncSession = Depends(get_db),
):
    cfg = get_config()
    user_id = get_authenticated_user_id(request, cfg)
    return await get_user_app_preferences(db, user_id, cfg)


@router.put("/preferences")
async def update_system_preferences(
    body: PreferencesUpdateRequest,
    request: Request,
    db: AsyncSession = Depends(get_db),
):
    cfg = get_config()
    user_id = get_authenticated_user_id(request, cfg)
    return await save_user_app_preferences(
        db,
        user_id,
        body.preferences,
        setup_completed=body.setup_completed,
        config=cfg,
    )


@router.get("/setup/status")
async def get_setup_status(
    request: Request,
    db: AsyncSession = Depends(get_db),
):
    cfg = get_config()
    user_id = _optional_user_id(request)
    queue_adapter = getattr(request.app.state, "queue_adapter", None)
    return await build_setup_status(db=db, config=cfg, queue_adapter=queue_adapter, user_id=user_id)


@router.post("/setup/test/{component}")
async def run_setup_component_test(
    component: str,
    request: Request,
    db: AsyncSession = Depends(get_db),
):
    allowed = {
        "database",
        "redis",
        "worker",
        "ffmpeg",
        "yt_dlp",
        "transcription",
        "ai",
        "storage",
        "youtube",
        "mcp",
    }
    normalized = component.strip().lower()
    if normalized not in allowed:
        raise HTTPException(status_code=400, detail=f"Unsupported setup component: {component}")
    cfg = get_config()
    queue_adapter = getattr(request.app.state, "queue_adapter", None)
    return await check_component_health(normalized, db=db, config=cfg, queue_adapter=queue_adapter)


@router.get("/diagnostics")
async def get_system_diagnostics(
    request: Request,
    db: AsyncSession = Depends(get_db),
):
    cfg = get_config()
    queue_adapter = getattr(request.app.state, "queue_adapter", None)
    return await build_safe_diagnostics(db=db, config=cfg, queue_adapter=queue_adapter)


@router.get("/resources")
async def get_system_resources(
    db: AsyncSession = Depends(get_db),
):
    cfg = get_config()
    return await build_resource_summary(db=db, config=cfg)


@router.get("/storage")
async def get_storage_usage(
    request: Request,
    db: AsyncSession = Depends(get_db),
):
    cfg = get_config()
    get_authenticated_user_id(request, cfg)
    return await summarize_storage_usage(cfg.temp_dir, db=db)


@router.post("/storage/reconcile")
async def trigger_storage_reconcile(
    request: Request,
    apply: bool = Query(False),
    db: AsyncSession = Depends(get_db),
):
    cfg = get_config()
    get_authenticated_user_id(request, cfg)
    storage = MediaStorage()
    return await reconcile_storage_audit(db, storage, apply=apply)

