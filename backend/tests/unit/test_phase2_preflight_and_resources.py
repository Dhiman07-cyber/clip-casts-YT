"""Unit tests for Phase 2: preflight metadata, warnings, progress, resume & resource admission."""

from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from src.api.routes import tasks
from src.config import Config, set_config_override
from src.download_progress import (
    DownloadProgressMetrics,
    classify_download_error,
    format_download_status_message,
    make_ytdlp_progress_hook,
    run_download_in_thread,
)
from src.workers import video_admission
from src.workers.resources import (
    ResourceSnapshot,
    assess_admission_headroom,
    check_disk_space,
    effective_available_ram_bytes,
)
from src import youtube_utils
from src.youtube_proxy import YouTubeDownloadError


def test_preflight_summarizes_exact_estimated_and_unknown_sizes():
    exact_info = {
        "id": "abc12345678",
        "title": "Exact File Video",
        "channel": "Demo Channel",
        "duration": 900,
        "webpage_url": "https://www.youtube.com/watch?v=abc12345678",
        "formats": [
            {"format_id": "137", "height": 1080, "fps": 30, "ext": "mp4", "vcodec": "avc1", "acodec": "none", "filesize": 300_000_000},
            {"format_id": "140", "vcodec": "none", "acodec": "mp4a", "abr": 128, "filesize": 15_000_000},
            {"format_id": "313", "height": 2160, "fps": 60, "ext": "webm", "vcodec": "vp9", "acodec": "none", "filesize": 1_200_000_000},
        ],
    }
    exact = youtube_utils.summarize_ytdlp_preflight(exact_info, target_height=1080)
    assert exact["estimated_size_bytes"] == 315_000_000
    assert exact["size_is_estimated"] is False
    assert exact["size_source"] == "exact"
    assert exact["has_video"] is True
    assert exact["has_audio"] is True
    assert len(exact["formats"]) == 2

    approx_info = {
        "duration": 1800,
        "formats": [
            {"format_id": "22", "height": 720, "ext": "mp4", "vcodec": "avc1", "acodec": "mp4a", "filesize_approx": 420_000_000}
        ],
    }
    approx = youtube_utils.summarize_ytdlp_preflight(approx_info)
    assert approx["estimated_size_bytes"] == 420_000_000
    assert approx["size_is_estimated"] is True
    assert approx["size_source"] == "approx"

    unknown_info = {"duration": 600, "formats": []}
    unknown = youtube_utils.summarize_ytdlp_preflight(unknown_info)
    assert unknown["estimated_size_bytes"] is None
    assert unknown["size_is_estimated"] is True
    assert unknown["size_source"] == "unknown"


@pytest.mark.asyncio
async def test_preflight_endpoint_returns_warnings_and_disk_check(monkeypatch, tmp_path):
    cfg = Config()
    cfg.temp_dir = str(tmp_path)
    cfg.youtube_max_height = 1080
    set_config_override(cfg)
    try:
        metadata = {
            "duration": 1500.0,
            "title": "Long Deep Dive",
            "channel": "Creator",
            "source_url": "https://www.youtube.com/watch?v=abcdefghijk",
            "estimated_size_bytes": 900_000_000,
            "size_is_estimated": True,
            "size_source": "approx",
            "has_video": True,
            "has_audio": True,
            "accessible": True,
            "is_live": False,
            "live_status": None,
            "resolution": "1920x1080",
            "fps": 30,
            "formats": [],
        }
        monkeypatch.setattr(tasks, "_cached_source_facts", AsyncMock(return_value=None))
        monkeypatch.setattr(tasks, "_cache_source_facts", AsyncMock())
        monkeypatch.setattr(tasks, "_admit_source_check", AsyncMock())
        monkeypatch.setattr(tasks, "_live_enabled", AsyncMock(return_value=False))
        monkeypatch.setattr(tasks, "_whole_video_enabled", AsyncMock(return_value=False))
        monkeypatch.setattr(tasks, "_preflight_youtube_source", AsyncMock(return_value=metadata))
        monkeypatch.setattr(tasks, "_get_auth_context", AsyncMock(return_value=SimpleNamespace(user_id="user-1", team_id=None)))
        monkeypatch.setattr(tasks.BillingService, "get_usage_summary", AsyncMock(return_value={"max_youtube_duration_seconds": None}))

        req_preflight = SimpleNamespace(
            json=AsyncMock(return_value={"url": "https://www.youtube.com/watch?v=abcdefghijk"}),
            query_params={},
        )
        full = await tasks.preflight_source(req_preflight, db=None)
        assert full["duration_warning"] is True
        assert full["large_file_warning"] is True
        assert full["requires_confirmation"] is True
        assert full["size_is_estimated"] is True
        assert full["disk_space"]["available_bytes"] is not None
        assert any(w["code"] == "LONG_SOURCE_DURATION" for w in full["warnings"])
        assert any(w["code"] == "LARGE_SOURCE_SIZE" for w in full["warnings"])

        # Backwards-compatible minimal /source-check response omits detailed warning bloat
        req_compact = SimpleNamespace(
            json=AsyncMock(return_value={"url": "https://www.youtube.com/watch?v=abcdefghijk"}),
            query_params={},
        )
        compact = await tasks.check_source(req_compact, db=None)
        assert set(compact.keys()) == {
            "source_type", "title", "duration_seconds", "max_duration_seconds", "fits", "min_range_seconds"
        }
    finally:
        set_config_override(None)


def test_download_error_classification_and_no_fabricated_eta():
    assert classify_download_error("ERROR: [youtube] xyz: Video unavailable") == "permanent"
    assert classify_download_error("Private video. Sign in if you've been granted access") == "permanent"
    assert classify_download_error("Unsupported URL: https://example.com/foo") == "permanent"
    assert classify_download_error("HTTP Error 429: Too Many Requests") == "transient"
    assert classify_download_error("Connection reset by peer") == "transient"

    captured: list[DownloadProgressMetrics] = []
    from src import download_progress

    token = download_progress._metrics_listener.set(captured.append)
    try:
        hook = make_ytdlp_progress_hook(quality="1080p", min_interval_seconds=0.0)
        # No total_bytes / total_bytes_estimate -> percent and eta MUST remain None
        hook({"status": "downloading", "downloaded_bytes": 5_000_000, "speed": 1_000_000})
        assert len(captured) == 1
        assert captured[0].percent is None
        assert captured[0].eta_seconds is None
        assert captured[0].downloaded_bytes == 5_000_000
        assert "MB downloaded" in format_download_status_message(captured[0])

        # With approximate total_bytes_estimate -> percent computed and marked estimated
        hook({"status": "downloading", "downloaded_bytes": 50_000_000, "total_bytes_estimate": 100_000_000, "speed": 2_000_000, "eta": 25})
        assert captured[1].percent == 50.0
        assert captured[1].total_bytes_is_estimated is True
        assert captured[1].eta_seconds == 25
    finally:
        download_progress._metrics_listener.reset(token)


@pytest.mark.asyncio
async def test_run_download_in_thread_delivers_metrics_callback():
    metrics_events = []

    def work():
        hook = make_ytdlp_progress_hook(quality="1080p", min_interval_seconds=0.0)
        hook({"status": "downloading", "downloaded_bytes": 1024 * 1024, "total_bytes": 2 * 1024 * 1024, "speed": 512000, "eta": 2})
        return "ok"

    res = await run_download_in_thread(
        work,
        progress_callback=AsyncMock(),
        metrics_callback=AsyncMock(side_effect=lambda m: metrics_events.append(m)),
    )
    assert res == "ok"
    assert len(metrics_events) == 1
    assert metrics_events[0].percent == 50.0
    assert metrics_events[0].total_bytes_is_estimated is False


def test_resumable_download_keeps_compatible_partial_and_stops_on_permanent_error(tmp_path, monkeypatch):
    cfg = Config()
    cfg.temp_dir = str(tmp_path)
    set_config_override(cfg)
    try:
        vid = "abcdefghijk"
        part = tmp_path / f"{vid}.mp4.part"
        part.write_bytes(b"partial-bytes-from-earlier-run")
        youtube_utils._write_download_meta(tmp_path, vid, quality="1080", url=f"https://www.youtube.com/watch?v={vid}")
        assert youtube_utils._prepare_resumable_download(tmp_path, vid, quality="1080") is True
        assert part.exists()

        # Incompatible format change clears old partial safely
        assert youtube_utils._prepare_resumable_download(tmp_path, vid, quality="720") is False
        assert not part.exists()

        # Permanent error fails on first attempt without sleeping through retries
        calls = {"n": 0}

        class _FakeYdl:
            def __init__(self, opts):
                assert opts["continuedl"] is True
                assert opts["nopart"] is False
                assert opts["overwrites"] is False

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def download(self, _urls):
                calls["n"] += 1
                raise youtube_utils.yt_dlp.utils.DownloadError("ERROR: Private video")

        monkeypatch.setattr(youtube_utils.yt_dlp, "YoutubeDL", _FakeYdl)
        with pytest.raises(YouTubeDownloadError):
            youtube_utils._download_youtube_video_with_ytdlp(
                f"https://www.youtube.com/watch?v={vid}", max_retries=3
            )
        assert calls["n"] == 1
    finally:
        set_config_override(None)


def test_resource_assessment_defers_under_pressure(monkeypatch, tmp_path):
    disk = check_disk_space(tmp_path, estimated_download_bytes=100_000_000)
    assert "available_bytes" in disk

    low_ram_snap = ResourceSnapshot(
        ram_total_bytes=4 * 1024**3,
        ram_available_bytes=200 * 1024**2,
        ram_used_percent=95.0,
        cpu_count=4,
        cpu_load_1m=2.0,
        cpu_load_per_core=0.5,
        disk_path=str(tmp_path),
        disk_total_bytes=100 * 1024**3,
        disk_available_bytes=20 * 1024**3,
        disk_used_bytes=80 * 1024**3,
    )
    monkeypatch.setattr("src.workers.resources.collect_resource_snapshot", lambda _p: low_ram_snap)
    res = assess_admission_headroom(tmp_path, active_jobs_count=1, transcription_provider="faster_whisper")
    assert res.admitted is False
    assert res.reason == "memory_pressure"
    assert "Waiting for resources" in (res.message or "")

    healthy_snap = ResourceSnapshot(
        ram_total_bytes=8 * 1024**3,
        ram_available_bytes=4 * 1024**3,
        ram_used_percent=50.0,
        cpu_count=4,
        cpu_load_1m=1.2,
        cpu_load_per_core=0.3,
        disk_path=str(tmp_path),
        disk_total_bytes=100 * 1024**3,
        disk_available_bytes=40 * 1024**3,
        disk_used_bytes=60 * 1024**3,
    )
    monkeypatch.setattr("src.workers.resources.collect_resource_snapshot", lambda _p: healthy_snap)
    ok = assess_admission_headroom(tmp_path, active_jobs_count=1, transcription_provider="faster_whisper")
    assert ok.admitted is True


def test_effective_available_ram_uses_the_tighter_container_ceiling(tmp_path):
    snapshot = ResourceSnapshot(
        ram_total_bytes=4 * 1024**3,
        ram_available_bytes=1500 * 1024**2,
        ram_used_percent=62.5,
        cpu_count=4,
        cpu_load_1m=0.5,
        cpu_load_per_core=0.12,
        disk_path=str(tmp_path),
        disk_total_bytes=100 * 1024**3,
        disk_available_bytes=80 * 1024**3,
        disk_used_bytes=20 * 1024**3,
        container_memory_limit_bytes=2 * 1024**3,
        container_memory_used_bytes=1200 * 1024**2,
        container_memory_used_percent=58.6,
    )
    # Host has 1.5 GiB free, but the worker cgroup only has 848 MiB headroom.
    assert effective_available_ram_bytes(snapshot) == 848 * 1024**2

    host_bound = ResourceSnapshot(
        ram_total_bytes=4 * 1024**3,
        ram_available_bytes=600 * 1024**2,
        ram_used_percent=85.0,
        cpu_count=4,
        cpu_load_1m=0.5,
        cpu_load_per_core=0.12,
        disk_path=str(tmp_path),
        disk_total_bytes=100 * 1024**3,
        disk_available_bytes=80 * 1024**3,
        disk_used_bytes=20 * 1024**3,
        container_memory_limit_bytes=2 * 1024**3,
        container_memory_used_bytes=200 * 1024**2,
        container_memory_used_percent=10.0,
    )
    assert effective_available_ram_bytes(host_bound) == 600 * 1024**2

    unknown = ResourceSnapshot(
        ram_total_bytes=None,
        ram_available_bytes=None,
        ram_used_percent=None,
        cpu_count=1,
        cpu_load_1m=None,
        cpu_load_per_core=None,
        disk_path=str(tmp_path),
        disk_total_bytes=None,
        disk_available_bytes=None,
        disk_used_bytes=None,
    )
    assert effective_available_ram_bytes(unknown) is None

