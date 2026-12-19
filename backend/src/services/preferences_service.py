"""Per-user non-secret application preferences, setup validation, and safe diagnostics."""

from __future__ import annotations

import asyncio
import importlib.util
import json
import logging
import os
import shutil
import subprocess
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, Optional

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from ..config import Config, get_config
from ..workers.resources import collect_resource_snapshot

logger = logging.getLogger(__name__)

# Strict allowlist of non-secret user preferences persisted in user_app_preferences.
# Deployment credentials, tokens, passwords, and API keys must NEVER be saved here.
PREFERENCE_DEFAULTS: Dict[str, Any] = {
    # General
    "theme": "system",
    "preferred_language": "en",
    "timezone": "UTC",
    "notify_on_completion": True,
    # Processing & ingestion warnings
    "default_clip_count": 5,
    "default_processing_mode": "fast",
    "duration_warning_seconds": 600,
    "file_size_warning_mb": 500,
    "low_disk_warning_gb": 5,
    # Transcription
    "preferred_transcription_provider": "faster_whisper",
    "transcription_language": "auto",
    "word_timestamps_enabled": True,
    "transcript_cache_enabled": True,
    # Captions
    "burn_in_captions": True,
    "default_caption_template": "default",
    "auto_suggest_caption_style": False,
    "opening_hook_overlay": True,
    "youtube_cc_upload": False,
    "caption_language": "auto",
    # Rendering
    "default_vertical_layout": "vertical",
    "render_resolution": "1080p",
    "encoding_quality": "ultrafast",
    # Storage & cleanup
    "source_retention_policy": "delete_on_completion",
    "temp_retention_hours": 24,
    "auto_cleanup_orphans": True,
    # YouTube Publishing
    "default_publishing_interval_minutes": 120,
    "default_upload_privacy": "private",
    "default_notify_subscribers": False,
    "default_category_id": "22",
    # AI & Integrations
    "caption_guidelines_enabled": True,
}

ALLOWED_PREFERENCE_KEYS = frozenset(PREFERENCE_DEFAULTS.keys())
SECRET_KEY_SUBSTRINGS = ("key", "secret", "token", "password", "credential", "database_url", "private")


def default_preferences_for_config(config: Config) -> Dict[str, Any]:
    """Return baseline preferences combining safe product defaults and non-secret config."""
    prefs = dict(PREFERENCE_DEFAULTS)
    prefs["default_processing_mode"] = config.default_processing_mode
    prefs["preferred_transcription_provider"] = config.transcription_provider
    prefs["transcription_language"] = config.transcription_language or "auto"
    prefs["source_retention_policy"] = getattr(config, "source_retention_policy", "delete_on_completion")
    prefs["duration_warning_seconds"] = getattr(config, "default_duration_warning_seconds", 600)
    prefs["file_size_warning_mb"] = getattr(config, "default_size_warning_mb", 500)
    prefs["low_disk_warning_gb"] = getattr(config, "default_low_disk_warning_gb", 5)
    prefs["caption_guidelines_enabled"] = getattr(config, "caption_guidelines_enabled", True)
    return prefs


def sanitize_preferences_patch(patch: Dict[str, Any]) -> Dict[str, Any]:
    """Keep only allowed non-secret scalar preferences with safe bounds."""
    cleaned: Dict[str, Any] = {}
    for key, val in patch.items():
        if key not in ALLOWED_PREFERENCE_KEYS:
            continue
        low_key = key.lower()
        if any(bad in low_key for bad in SECRET_KEY_SUBSTRINGS):
            continue
        if key == "default_clip_count" and isinstance(val, (int, float)) and not isinstance(val, bool):
            cleaned[key] = max(1, min(20, int(val)))
        elif key == "duration_warning_seconds" and isinstance(val, (int, float)) and not isinstance(val, bool):
            cleaned[key] = max(60, min(14400, int(val)))
        elif key == "file_size_warning_mb" and isinstance(val, (int, float)) and not isinstance(val, bool):
            cleaned[key] = max(50, min(50000, int(val)))
        elif key == "low_disk_warning_gb" and isinstance(val, (int, float)) and not isinstance(val, bool):
            cleaned[key] = max(1, min(500, int(val)))
        elif key == "default_publishing_interval_minutes" and isinstance(val, (int, float)) and not isinstance(val, bool):
            cleaned[key] = max(15, min(10080, int(val)))
        elif key == "temp_retention_hours" and isinstance(val, (int, float)) and not isinstance(val, bool):
            cleaned[key] = max(1, min(720, int(val)))
        elif key == "source_retention_policy":
            s = str(val or "").strip().lower()
            cleaned[key] = s if s in {"delete_on_completion", "retain"} else "delete_on_completion"
        elif key == "default_upload_privacy":
            s = str(val or "").strip().lower()
            cleaned[key] = s if s in {"private", "unlisted", "public"} else "private"
        elif isinstance(val, (bool, int, float, str)):
            cleaned[key] = val
    return cleaned


async def get_user_app_preferences(
    db: Optional[AsyncSession],
    user_id: str,
    config: Optional[Config] = None,
) -> Dict[str, Any]:
    """Load merged per-user preferences from ``user_app_preferences`` with fallback defaults."""
    cfg = config or get_config()
    defaults = default_preferences_for_config(cfg)
    if db is None:
        return {"preferences": defaults, "setup_completed": False}
    try:
        async with db.begin_nested():
            row = (
                await db.execute(
                    text(
                        """
                        SELECT preferences, setup_completed, updated_at
                        FROM user_app_preferences
                        WHERE user_id = :user_id
                        """
                    ),
                    {"user_id": user_id},
                )
            ).first()
        if row is None:
            return {"preferences": defaults, "setup_completed": False, "updated_at": None}
        stored = row.preferences if isinstance(row.preferences, dict) else {}
        merged = {**defaults, **sanitize_preferences_patch(stored)}
        return {
            "preferences": merged,
            "setup_completed": bool(row.setup_completed),
            "updated_at": row.updated_at.isoformat() if row.updated_at else None,
        }
    except Exception as exc:
        logger.debug("Falling back to default preferences for user %s: %s", user_id, exc)
        return {"preferences": defaults, "setup_completed": False, "updated_at": None}


async def save_user_app_preferences(
    db: AsyncSession,
    user_id: str,
    patch: Optional[Dict[str, Any]] = None,
    *,
    setup_completed: Optional[bool] = None,
    config: Optional[Config] = None,
) -> Dict[str, Any]:
    """Persist validated non-secret preferences for ``user_id`` cleanly."""
    cfg = config or get_config()
    current = await get_user_app_preferences(db, user_id, cfg)
    merged = {**current["preferences"], **sanitize_preferences_patch(patch or {})}
    next_setup = current["setup_completed"] if setup_completed is None else bool(setup_completed)

    try:
        async with db.begin_nested():
            await db.execute(
                text(
                    """
                    INSERT INTO user_app_preferences (user_id, preferences, setup_completed, updated_at)
                    VALUES (:user_id, CAST(:prefs AS jsonb), :setup_completed, CURRENT_TIMESTAMP)
                    ON CONFLICT (user_id) DO UPDATE SET
                        preferences = EXCLUDED.preferences,
                        setup_completed = EXCLUDED.setup_completed,
                        updated_at = CURRENT_TIMESTAMP
                    """
                ),
                {
                    "user_id": user_id,
                    "prefs": json.dumps(merged),
                    "setup_completed": next_setup,
                },
            )
        await db.commit()
    except Exception as exc:
        logger.warning("Could not persist user_app_preferences: %s", exc)
        raise

    return await get_user_app_preferences(db, user_id, cfg)


def _binary_version(cmd: list[str]) -> tuple[bool, Optional[str]]:
    exe = shutil.which(cmd[0])
    if not exe:
        return False, None
    try:
        out = subprocess.check_output(cmd, stderr=subprocess.STDOUT, timeout=5, text=True)
        first = out.strip().splitlines()[0] if out.strip() else "available"
        return True, first[:140]
    except Exception:
        return True, exe


async def check_component_health(
    component: str,
    *,
    db: Optional[AsyncSession] = None,
    config: Optional[Config] = None,
    queue_adapter: Any = None,
) -> Dict[str, Any]:
    """Run a targeted non-destructive check on a single subsystem."""
    cfg = config or get_config()
    name = component.strip().lower()

    if name == "database":
        if db is None:
            return {"component": "database", "ok": False, "status": "unavailable", "detail": "No database session"}
        try:
            await db.execute(text("SELECT 1"))
            return {"component": "database", "ok": True, "status": "connected", "detail": "PostgreSQL responded to SELECT 1"}
        except Exception as exc:
            return {"component": "database", "ok": False, "status": "error", "detail": str(exc)[:200]}

    if name == "redis":
        try:
            if queue_adapter is not None:
                pool = await queue_adapter.get_pool()
            else:
                from ..workers.job_queue import JobQueue
                pool = await JobQueue.get_pool()
            await pool.ping()
            return {"component": "redis", "ok": True, "status": "connected", "detail": "Redis PING succeeded"}
        except Exception as exc:
            return {"component": "redis", "ok": False, "status": "disconnected", "detail": str(exc)[:200]}

    if name == "worker":
        try:
            from arq.constants import health_check_key_suffix
            from ..workers.job_queue import DEFAULT_QUEUE_NAME, JobQueue
            pool = await (queue_adapter.get_pool() if queue_adapter is not None else JobQueue.get_pool())
            hb = await pool.get(DEFAULT_QUEUE_NAME + health_check_key_suffix)
            ok = bool(hb)
            return {
                "component": "worker",
                "ok": ok,
                "status": "healthy" if ok else "unavailable",
                "detail": "Video worker heartbeat active" if ok else "Video worker heartbeat not found in Redis",
            }
        except Exception as exc:
            return {"component": "worker", "ok": False, "status": "error", "detail": str(exc)[:200]}

    if name == "ffmpeg":
        ok_ff, detail_ff = await asyncio.to_thread(_binary_version, ["ffmpeg", "-version"])
        ok_fp, _ = await asyncio.to_thread(_binary_version, ["ffprobe", "-version"])
        ok = ok_ff and ok_fp
        return {
            "component": "ffmpeg",
            "ok": ok,
            "status": "available" if ok else "missing",
            "detail": detail_ff or "ffmpeg or ffprobe binary not found on PATH",
        }

    if name == "yt_dlp":
        spec = importlib.util.find_spec("yt_dlp")
        ok = spec is not None
        detail = "yt-dlp Python module installed" if ok else "yt-dlp package missing"
        return {"component": "yt_dlp", "ok": ok, "status": "available" if ok else "missing", "detail": detail}

    if name == "transcription":
        provider = cfg.transcription_provider
        if provider == "faster_whisper":
            spec = importlib.util.find_spec("faster_whisper")
            ok = spec is not None
            return {
                "component": "transcription",
                "ok": ok,
                "status": "available" if ok else "missing",
                "provider": provider,
                "model": cfg.faster_whisper_model,
                "detail": (
                    f"faster-whisper ({cfg.faster_whisper_model}, {cfg.faster_whisper_compute_type}) ready"
                    if ok
                    else "faster_whisper package missing"
                ),
            }
        if provider == "assemblyai":
            ok = bool(cfg.assembly_ai_api_key)
            return {
                "component": "transcription",
                "ok": ok,
                "status": "configured" if ok else "unconfigured",
                "provider": provider,
                "detail": "AssemblyAI API key configured" if ok else "ASSEMBLY_AI_API_KEY is not set",
            }
        return {
            "component": "transcription",
            "ok": True,
            "status": "configured",
            "provider": provider,
            "detail": f"Using transcription provider: {provider}",
        }

    if name == "ai":
        has_key = any(
            [
                cfg.google_api_key,
                cfg.openai_api_key,
                cfg.anthropic_api_key,
                cfg.openrouter_api_key,
                bool(str(cfg.llm or "").lower().startswith("ollama:")),
            ]
        )
        return {
            "component": "ai",
            "ok": has_key,
            "status": "connected" if has_key else "unconfigured",
            "model": cfg.llm,
            "detail": (
                f"Configured LLM: {cfg.llm}"
                if has_key
                else "Set GOOGLE_API_KEY (or OPENAI_API_KEY / ANTHROPIC_API_KEY / OLLAMA) in .env"
            ),
        }

    if name == "storage":
        temp_dir = Path(cfg.temp_dir)
        writable = temp_dir.exists() and os.access(temp_dir, os.W_OK)
        snap = collect_resource_snapshot(temp_dir)
        avail_gb = round((snap.disk_available_bytes or 0) / (1024**3), 2) if snap.disk_available_bytes else None
        ok = writable and ((snap.disk_available_bytes or 0) >= 1500 * 1024 * 1024)
        return {
            "component": "storage",
            "ok": ok,
            "status": "sufficient" if ok else ("low_disk" if writable else "unwritable"),
            "temp_dir": str(temp_dir),
            "available_gb": avail_gb,
            "object_storage_enabled": cfg.media_storage == "s3",
            "detail": (
                f"{avail_gb} GiB free at {temp_dir}"
                if avail_gb is not None
                else f"Storage directory ready: {temp_dir}"
            ),
        }

    if name == "youtube":
        has_oauth = bool(cfg.youtube_google_client_id and cfg.youtube_google_client_secret)
        has_data_key = bool(cfg.resolve_youtube_data_api_key())
        return {
            "component": "youtube",
            "ok": True,
            "optional": True,
            "status": "configured" if has_oauth else "optional_unconfigured",
            "oauth_configured": has_oauth,
            "data_api_key_configured": has_data_key,
            "detail": (
                "YouTube OAuth credentials configured (publishing enabled)"
                if has_oauth
                else "Optional: configure YOUTUBE_GOOGLE_CLIENT_ID & SECRET only if publishing directly to YouTube"
            ),
        }

    if name == "mcp":
        mcp_url = os.getenv("MCP_SERVER_URL", "http://mcp:9100")
        return {
            "component": "mcp",
            "ok": True,
            "optional": True,
            "status": "available",
            "endpoint": mcp_url,
            "detail": "MCP automation endpoint configured",
        }

    return {"component": name, "ok": False, "status": "unknown", "detail": f"Unknown component: {name}"}


def _format_gib(value: Optional[int]) -> Optional[str]:
    if value is None:
        return None
    return f"{value / (1024 ** 3):.2f} GiB"


def build_measurement_scope(snap: Any) -> tuple[Dict[str, Any], Dict[str, Any]]:
    """Describe where each resource measurement comes from, without inventing host data.

    A container can see the Docker virtual disk that backs its filesystem and
    named volumes, but not the physical Windows host drive or a separately
    bounded WSL2 virtual disk capacity. Keep those scopes explicit.
    """
    avail_text = _format_gib(snap.disk_available_bytes)
    total_text = _format_gib(snap.disk_total_bytes)
    if avail_text and total_text:
        docker_line = f"Docker virtual disk: {avail_text} available of {total_text} total"
    elif avail_text:
        docker_line = f"Docker virtual disk: {avail_text} available"
    else:
        docker_line = "Docker virtual disk: Not measurable from container"

    measurement_scope: Dict[str, Any] = {
        "ram": "Docker host VM (WSL2) and this container's cgroup limit",
        "disk": "Docker virtual disk seen from inside the container, not the physical Windows host drive",
        "host_drive": "Physical Windows host drive (C:)",
        "wsl2_virtual_disk": "WSL2 virtual disk: hosts the Docker Desktop data disk; not separately measurable from inside a container",
        "docker_virtual_disk": "Docker virtual disk: filesystem capacity visible inside the container",
        "container_filesystem": "Container overlay filesystem: reports the same backing Docker virtual disk capacity",
        "docker_volume": "Docker named volumes: share the Docker virtual disk; per-volume capacity is not quota-limited",
        "host_drive_capacity": "Not available from container",
        "docker_virtual_disk_line": docker_line,
        "display_lines": [
            "Host drive capacity: Not available from container",
            docker_line,
        ],
    }
    disk_measurements: Dict[str, Any] = {
        "host_drive": {
            "scope": "physical_windows_host_drive",
            "label": "Physical Windows host drive (C:)",
            "available_bytes": None,
            "total_bytes": None,
            "detail": "Host drive capacity: Not available from container",
        },
        "wsl2_virtual_disk": {
            "scope": "wsl2_virtual_disk",
            "label": "WSL2 virtual disk",
            "available_bytes": None,
            "total_bytes": None,
            "detail": "Hosts the Docker Desktop data disk; not separately measurable from inside a container",
        },
        "docker_virtual_disk": {
            "scope": "docker_virtual_disk",
            "label": "Docker virtual disk",
            "path": snap.disk_path,
            "total_bytes": snap.disk_total_bytes,
            "available_bytes": snap.disk_available_bytes,
            "used_bytes": snap.disk_used_bytes,
            "detail": docker_line,
        },
        "container_filesystem": {
            "scope": "container_filesystem",
            "label": "Container filesystem",
            "path": snap.disk_path,
            "total_bytes": snap.disk_total_bytes,
            "available_bytes": snap.disk_available_bytes,
            "used_bytes": snap.disk_used_bytes,
            "detail": "Overlay filesystem inside the container; reports the Docker virtual disk capacity above, not the Windows host drive",
        },
        "docker_volume": {
            "scope": "docker_volume",
            "label": "Docker named volumes",
            "detail": "Named volumes (for example uploads) share the Docker virtual disk; per-volume capacity is not quota-limited",
        },
    }
    return measurement_scope, disk_measurements


async def build_setup_status(
    *,
    db: Optional[AsyncSession] = None,
    config: Optional[Config] = None,
    queue_adapter: Any = None,
    user_id: Optional[str] = None,
) -> Dict[str, Any]:
    """Return full setup readiness checklist (non-secret) for Setup Wizard and /status."""
    cfg = config or get_config()
    components = ["database", "redis", "worker", "ffmpeg", "yt_dlp", "transcription", "ai", "storage", "youtube", "mcp"]
    checks = {}
    for comp in components:
        checks[comp] = await check_component_health(comp, db=db, config=cfg, queue_adapter=queue_adapter)

    required_ok = all(
        checks[k]["ok"] for k in ("database", "redis", "ffmpeg", "yt_dlp", "transcription", "ai", "storage")
    )
    setup_completed = False
    if user_id and db is not None:
        prefs = await get_user_app_preferences(db, user_id, cfg)
        setup_completed = prefs["setup_completed"]

    snap = collect_resource_snapshot(cfg.temp_dir)
    measurement_scope, disk_measurements = build_measurement_scope(snap)
    return {
        "ready_for_clipping": required_ok,
        "setup_completed": setup_completed,
        "checks": checks,
        "hardware": snap.to_dict(),
        "measurement_scope": measurement_scope,
        "disk_measurements": disk_measurements,
    }


async def build_resource_summary(
    *,
    db: Optional[AsyncSession] = None,
    config: Optional[Config] = None,
) -> Dict[str, Any]:
    """Return lightweight live hardware, queue, and temporary-cleanup status."""
    from ..workers.media_cleanup import summarize_storage_usage

    cfg = config or get_config()
    snap = collect_resource_snapshot(cfg.temp_dir)
    measurement_scope, disk_measurements = build_measurement_scope(snap)
    storage_summary = await summarize_storage_usage(cfg.temp_dir, db=db)

    active_jobs = 0
    queued_jobs = 0
    current_stages: list[str] = []
    pending_cleanup_tasks = 0

    if db is not None:
        try:
            async with db.begin_nested():
                rows = await db.execute(
                    text("""
                        SELECT status, processing_stage
                        FROM tasks
                        WHERE status IN ('processing', 'queued')
                    """)
                )
                for row in rows:
                    if row.status == "processing":
                        active_jobs += 1
                        if row.processing_stage:
                            current_stages.append(str(row.processing_stage))
                    elif row.status == "queued":
                        queued_jobs += 1
                pending_cleanup_tasks = int(
                    (
                        await db.execute(
                            text("""
                                SELECT COUNT(*) FROM tasks
                                WHERE status = 'completed'
                                  AND source_metadata->>'cleanup_status' = 'cleanup_pending'
                            """)
                        )
                    ).scalar()
                    or 0
                )
        except Exception:
            pass

    cats = storage_summary.get("categories") or {}
    temp_bytes = int((cats.get("temp_scratch") or {}).get("bytes") or 0) + int(
        (cats.get("youtube-cache") or {}).get("bytes") or 0
    )
    pending_deletions = int(storage_summary.get("pending_deletions") or 0)
    pending_cleanup_items = pending_deletions + pending_cleanup_tasks

    warnings: list[str] = []
    if snap.ram_used_percent is not None and snap.ram_used_percent >= 85.0:
        warnings.append(f"High Docker host VM memory usage ({snap.ram_used_percent}%).")
    if (
        snap.container_memory_used_percent is not None
        and snap.container_memory_used_percent >= 85.0
    ):
        limit_mb = int((snap.container_memory_limit_bytes or 0) / (1024 * 1024))
        warnings.append(
            f"Backend container at {snap.container_memory_used_percent}% of its {limit_mb} MB limit."
        )
    low_disk_bytes = getattr(cfg, "default_low_disk_warning_gb", 5) * 1024 * 1024 * 1024
    if snap.disk_available_bytes is not None and snap.disk_available_bytes < low_disk_bytes:
        avail_gb = round(snap.disk_available_bytes / (1024**3), 2)
        warnings.append(f"Low Docker data disk space ({avail_gb} GiB free).")
    if snap.cpu_load_per_core is not None and snap.cpu_load_per_core >= 1.5:
        warnings.append(f"Elevated CPU load ({snap.cpu_load_1m} across {snap.cpu_count} logical CPUs).")
    if pending_cleanup_items > 0:
        warnings.append(f"{pending_cleanup_items} cleanup item(s) pending retry.")

    return {
        "hardware": snap.to_dict(),
        "measurement_scope": measurement_scope,
        "disk_measurements": disk_measurements,
        "pipeline": {
            "active_jobs": active_jobs,
            "queued_jobs": queued_jobs,
            "current_stages": list(dict.fromkeys(current_stages)),
            "worker_max_jobs": int(os.getenv("VIDEO_WORKER_MAX_JOBS", "1") or 1),
            "worker_cpu_limit": os.getenv("WORKER_CPU_LIMIT", "2.0"),
        },
        "storage": {
            "temp_storage_bytes": temp_bytes,
            "managed_bytes": storage_summary.get("managed_bytes", 0),
            "pending_deletions": pending_deletions,
            "pending_cleanup_tasks": pending_cleanup_tasks,
            "cleanup_status": "pending" if pending_cleanup_items > 0 else "complete",
        },
        "warnings": warnings,
        "status": "warning" if warnings else "healthy",
    }


async def build_safe_diagnostics(
    *,
    db: Optional[AsyncSession] = None,
    config: Optional[Config] = None,
    queue_adapter: Any = None,
) -> Dict[str, Any]:
    """Generate a redacted diagnostics export containing zero secrets, tokens, or PII."""
    cfg = config or get_config()
    status_bundle = await build_setup_status(db=db, config=cfg, queue_adapter=queue_adapter)

    task_counts: Dict[str, int] = {}
    if db is not None:
        try:
            async with db.begin_nested():
                rows = await db.execute(
                    text("SELECT status, COUNT(*) AS cnt FROM tasks GROUP BY status")
                )
                task_counts = {str(r.status): int(r.cnt) for r in rows}
        except Exception:
            task_counts = {}

    return {
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "application": "Clips-Cast-YT",
        "version": "0.2.0",
        "ready_for_clipping": status_bundle["ready_for_clipping"],
        "services": status_bundle["checks"],
        "resources": status_bundle["hardware"],
        "measurement_scope": status_bundle.get("measurement_scope"),
        "disk_measurements": status_bundle.get("disk_measurements"),
        "tasks_by_status": task_counts,
        "config_flags": {
            "transcription_provider": cfg.transcription_provider,
            "faster_whisper_model": cfg.faster_whisper_model,
            "clip_render_concurrency": cfg.clip_render_concurrency,
            "video_job_user_concurrency": cfg.video_job_user_concurrency,
            "source_retention_policy": getattr(cfg, "source_retention_policy", "delete_on_completion"),
            "caption_guidelines_enabled": getattr(cfg, "caption_guidelines_enabled", True),
            "media_storage": cfg.media_storage,
            "youtube_oauth_configured": bool(cfg.youtube_google_client_id and cfg.youtube_google_client_secret),
        },
    }
