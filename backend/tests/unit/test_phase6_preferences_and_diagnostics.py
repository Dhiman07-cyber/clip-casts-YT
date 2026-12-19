from __future__ import annotations

import json
from types import SimpleNamespace

import pytest

from src.config import Config
from src.services.preferences_service import (
    build_measurement_scope,
    build_resource_summary,
    build_safe_diagnostics,
    build_setup_status,
    check_component_health,
    sanitize_preferences_patch,
)
from src.workers.resources import ResourceSnapshot


def test_sanitize_preferences_patch_strips_secrets_and_clamps_values():
    raw = {
        "default_clip_count": 999,
        "duration_warning_seconds": 5,
        "source_retention_policy": "retain",
        "google_api_key": "should-never-be-stored",
        "youtube_client_secret": "nope",
        "refresh_token": "nope",
        "theme": "dark",
    }
    cleaned = sanitize_preferences_patch(raw)
    assert cleaned["default_clip_count"] == 20
    assert cleaned["duration_warning_seconds"] == 60
    assert cleaned["source_retention_policy"] == "retain"
    assert cleaned["theme"] == "dark"
    assert "google_api_key" not in cleaned
    assert "youtube_client_secret" not in cleaned
    assert "refresh_token" not in cleaned


@pytest.mark.asyncio
async def test_build_safe_diagnostics_never_exposes_secrets(tmp_path):
    cfg = Config()
    cfg.temp_dir = str(tmp_path)
    cfg.google_api_key = "AIza-FAKE-SECRET-NEVER-LEAK"
    cfg.youtube_google_client_id = "client-id"
    cfg.youtube_google_client_secret = "FAKE-CLIENT-SECRET-NEVER-LEAK"

    diag = await build_safe_diagnostics(db=None, config=cfg)
    serialized = json.dumps(diag)
    assert "AIza-FAKE-SECRET-NEVER-LEAK" not in serialized
    assert "FAKE-CLIENT-SECRET-NEVER-LEAK" not in serialized
    assert diag["config_flags"]["youtube_oauth_configured"] is True
    assert diag["services"]["ai"]["ok"] is True


def _fake_resource_snapshot():
    gib = 1024 ** 3
    return ResourceSnapshot(
        ram_total_bytes=8 * gib,
        ram_available_bytes=5 * gib,
        ram_used_percent=37.5,
        cpu_count=8,
        cpu_load_1m=0.4,
        cpu_load_per_core=0.05,
        disk_path="/app/uploads",
        disk_total_bytes=1007 * gib,
        disk_available_bytes=921 * gib,
        disk_used_bytes=86 * gib,
        container_memory_limit_bytes=1024 * 1024 * 1024,
        container_memory_used_bytes=256 * 1024 * 1024,
        container_memory_used_percent=25.0,
    )


def test_measurement_scope_never_invents_host_drive_capacity(tmp_path):
    snap = _fake_resource_snapshot()
    scope, measurements = build_measurement_scope(snap)

    docker_line = "Docker virtual disk: 921.00 GiB available of 1007.00 GiB total"
    assert snap.disk_scope == "docker_virtual_disk"
    assert scope["host_drive_capacity"] == "Not available from container"
    assert scope["display_lines"] == [
        "Host drive capacity: Not available from container",
        docker_line,
    ]
    assert scope["disk"] == (
        "Docker virtual disk seen from inside the container, not the physical Windows host drive"
    )

    assert measurements["host_drive"]["scope"] == "physical_windows_host_drive"
    assert measurements["host_drive"]["available_bytes"] is None
    assert measurements["host_drive"]["total_bytes"] is None
    assert measurements["host_drive"]["detail"] == "Host drive capacity: Not available from container"

    assert measurements["wsl2_virtual_disk"]["available_bytes"] is None
    assert measurements["wsl2_virtual_disk"]["total_bytes"] is None
    assert measurements["docker_virtual_disk"] == {
        "scope": "docker_virtual_disk",
        "label": "Docker virtual disk",
        "path": "/app/uploads",
        "total_bytes": snap.disk_total_bytes,
        "available_bytes": snap.disk_available_bytes,
        "used_bytes": snap.disk_used_bytes,
        "detail": docker_line,
    }
    assert measurements["container_filesystem"]["path"] == "/app/uploads"
    assert measurements["container_filesystem"]["available_bytes"] == snap.disk_available_bytes
    assert "not the Windows host drive" in measurements["container_filesystem"]["detail"]
    assert "share the Docker virtual disk" in measurements["docker_volume"]["detail"]


@pytest.mark.asyncio
async def test_diagnostics_payloads_expose_measured_docker_disk_and_explicit_host_scope(
    tmp_path, monkeypatch
):
    cfg = Config()
    cfg.temp_dir = str(tmp_path)
    snap = _fake_resource_snapshot()
    monkeypatch.setattr(
        "src.services.preferences_service.collect_resource_snapshot",
        lambda _path: snap,
    )

    setup = await build_setup_status(db=None, config=cfg)
    resources = await build_resource_summary(db=None, config=cfg)
    diagnostics = await build_safe_diagnostics(db=None, config=cfg)

    expected_lines = [
        "Host drive capacity: Not available from container",
        "Docker virtual disk: 921.00 GiB available of 1007.00 GiB total",
    ]
    assert setup["hardware"]["disk_scope"] == "docker_virtual_disk"
    for payload in (setup, resources, diagnostics):
        assert payload["measurement_scope"]["display_lines"] == expected_lines
        assert payload["disk_measurements"]["host_drive"]["available_bytes"] is None
        assert payload["disk_measurements"]["wsl2_virtual_disk"]["total_bytes"] is None
        assert (
            payload["disk_measurements"]["docker_virtual_disk"]["available_bytes"]
            == 921 * 1024 ** 3
        )
        serialized = json.dumps(payload)
        assert "Host drive capacity: Not available from container" in serialized
        assert expected_lines[1] in serialized


@pytest.mark.asyncio
async def test_check_component_health_optional_youtube_does_not_fail_core(tmp_path):
    cfg = Config()
    cfg.temp_dir = str(tmp_path)
    cfg.youtube_google_client_id = None
    cfg.youtube_google_client_secret = None
    res = await check_component_health("youtube", config=cfg)
    assert res["ok"] is True
    assert res["optional"] is True
    assert res["status"] == "optional_unconfigured"

    unknown = await check_component_health("not-a-service", config=cfg)
    assert unknown["ok"] is False
    assert unknown["status"] == "unknown"

