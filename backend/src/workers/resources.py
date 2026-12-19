"""Resource monitoring and admission headroom checks for CPU/RAM/disk-bound workers.

Designed for 4-core/8-thread, 8 GB RAM (WSL2 / Docker Desktop) hardware as well
as larger servers without adding heavy dependencies. Uses Linux cgroup v2/v1
limits and ``/proc`` metrics when available, with portable fallbacks on other
platforms.
"""

from __future__ import annotations

import logging
import math
import os
import shutil
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any, Optional

logger = logging.getLogger(__name__)

# Conservative hardware guard defaults tailored for an 8 GiB / 4-core host.
DEFAULT_MIN_FREE_RAM_BYTES = 512 * 1024 * 1024  # 512 MiB headroom
DEFAULT_MAX_RAM_USAGE_PCT = 88.0
DEFAULT_MAX_LOAD_PER_CORE = 1.65
DEFAULT_MIN_FREE_DISK_BYTES = 1500 * 1024 * 1024  # 1.5 GiB headroom
DEFAULT_LOW_DISK_WARNING_BYTES = 5 * 1024 * 1024 * 1024  # 5 GiB

_WHISPER_RAM_ESTIMATES = {
    "tiny": 350 * 1024 * 1024,
    "tiny.en": 350 * 1024 * 1024,
    "base": 550 * 1024 * 1024,
    "base.en": 550 * 1024 * 1024,
    "small": 950 * 1024 * 1024,
    "small.en": 950 * 1024 * 1024,
    "medium": 1800 * 1024 * 1024,
    "medium.en": 1800 * 1024 * 1024,
    "large": 3200 * 1024 * 1024,
    "large-v2": 3200 * 1024 * 1024,
    "large-v3": 3200 * 1024 * 1024,
}


@dataclass(frozen=True)
class ResourceSnapshot:
    """Point-in-time host/container compute and disk resource measurements.

    ``ram_*`` describes the Docker host VM (WSL2): the memory budget shared by
    every container on this machine. ``container_*`` describes only the process
    that called us, bounded by its Compose ``mem_limit``. They are deliberately
    separate: a 1 GiB backend limit is not the host's RAM.

    ``disk_*`` is the filesystem the container sees (the Docker virtual disk on
    Docker Desktop). Its capacity is the virtual disk, not the Windows SSD, so
    it cannot be used to infer free space on the host drive.
    """

    ram_total_bytes: Optional[int]
    ram_available_bytes: Optional[int]
    ram_used_percent: Optional[float]
    cpu_count: int
    cpu_load_1m: Optional[float]
    cpu_load_per_core: Optional[float]
    disk_path: str
    disk_total_bytes: Optional[int]
    disk_available_bytes: Optional[int]
    disk_used_bytes: Optional[int]
    container_memory_limit_bytes: Optional[int] = None
    container_memory_used_bytes: Optional[int] = None
    container_memory_used_percent: Optional[float] = None
    ram_scope: str = "docker_host_vm"
    disk_scope: str = "docker_virtual_disk"

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass(frozen=True)
class AdmissionAssessment:
    """Result of checking whether a heavy video job should start now or wait."""

    admitted: bool
    reason: Optional[str]
    message: Optional[str]
    snapshot: ResourceSnapshot
    estimated_required_ram_bytes: int
    estimated_required_disk_bytes: int

    def to_dict(self) -> dict[str, Any]:
        return {
            "admitted": self.admitted,
            "reason": self.reason,
            "message": self.message,
            "estimated_required_ram_bytes": self.estimated_required_ram_bytes,
            "estimated_required_disk_bytes": self.estimated_required_disk_bytes,
            "snapshot": self.snapshot.to_dict(),
        }


def _read_int_file(path: Path) -> Optional[int]:
    try:
        raw = path.read_text(encoding="utf-8").strip()
    except OSError:
        return None
    if not raw or raw == "max":
        return None
    try:
        value = int(raw)
        # cgroup v1 uses huge sentinel values close to 2^63 when unlimited.
        return value if 0 < value < (1 << 50) else None
    except ValueError:
        return None


def _proc_meminfo_bytes() -> tuple[Optional[int], Optional[int]]:
    meminfo = Path("/proc/meminfo")
    if not meminfo.exists():
        return None, None
    total_kb: Optional[int] = None
    avail_kb: Optional[int] = None
    free_kb: Optional[int] = None
    try:
        for line in meminfo.read_text(encoding="utf-8").splitlines():
            if line.startswith("MemTotal:"):
                total_kb = int(line.split()[1])
            elif line.startswith("MemAvailable:"):
                avail_kb = int(line.split()[1])
            elif line.startswith("MemFree:"):
                free_kb = int(line.split()[1])
    except (OSError, ValueError, IndexError):
        return None, None
    total = total_kb * 1024 if total_kb is not None else None
    avail = (avail_kb if avail_kb is not None else free_kb)
    return total, (avail * 1024 if avail is not None else None)


def _container_memory_bytes() -> tuple[Optional[int], Optional[int]]:
    """Return ``(limit_bytes, used_bytes)`` for this container's cgroup.

    The limit is the Compose ``mem_limit`` (or the machine when unlimited);
    ``used`` is the current charge of the whole container. Both are ``None``
    when no cgroup memory controller is readable.
    """

    # cgroup v2 (Docker Desktop / WSL2 / modern Linux)
    cg2_max = _read_int_file(Path("/sys/fs/cgroup/memory.max"))
    cg2_cur = _read_int_file(Path("/sys/fs/cgroup/memory.current"))
    if cg2_max is not None and cg2_cur is not None:
        return cg2_max, cg2_cur

    # cgroup v1 fallback
    cg1_max = _read_int_file(Path("/sys/fs/cgroup/memory/memory.limit_in_bytes"))
    cg1_cur = _read_int_file(Path("/sys/fs/cgroup/memory/memory.usage_in_bytes"))
    if cg1_max is not None and cg1_cur is not None:
        return cg1_max, cg1_cur

    return None, None


def _cpu_load_1m() -> Optional[float]:
    try:
        load1, _, _ = os.getloadavg()
        return round(float(load1), 2)
    except (AttributeError, OSError):
        loadavg = Path("/proc/loadavg")
        if loadavg.exists():
            try:
                return round(float(loadavg.read_text(encoding="utf-8").split()[0]), 2)
            except (OSError, ValueError, IndexError):
                return None
    return None


def _resolve_existing_dir(path: str | Path) -> Path:
    candidate = Path(path)
    while not candidate.exists() and candidate.parent != candidate:
        candidate = candidate.parent
    return candidate


def read_disk_usage(path: str | Path) -> tuple[Optional[int], Optional[int], Optional[int]]:
    """Return ``(total_bytes, available_bytes, used_bytes)`` for ``path``."""
    target = _resolve_existing_dir(path)
    try:
        usage = shutil.disk_usage(target)
        return int(usage.total), int(usage.free), int(usage.used)
    except OSError:
        return None, None, None


def collect_resource_snapshot(disk_path: str | Path) -> ResourceSnapshot:
    """Gather current RAM, CPU load, and disk metrics without raising.

    RAM is reported for the Docker host VM (WSL2) and separately for this
    container, so callers can tell a service ceiling apart from machine memory.
    """
    ram_total, ram_avail = _proc_meminfo_bytes()
    ram_used_pct: Optional[float] = None
    if ram_total and ram_avail is not None and ram_total > 0:
        ram_used_pct = round(((ram_total - ram_avail) / ram_total) * 100.0, 1)

    container_limit, container_used = _container_memory_bytes()
    container_used_pct: Optional[float] = None
    if container_limit and container_used is not None and container_limit > 0:
        container_used_pct = round((container_used / container_limit) * 100.0, 1)

    cpus = max(1, int(os.cpu_count() or 1))
    load_1m = _cpu_load_1m()
    load_per_core = round(load_1m / cpus, 2) if load_1m is not None else None
    disk_total, disk_avail, disk_used = read_disk_usage(disk_path)

    return ResourceSnapshot(
        ram_total_bytes=ram_total,
        ram_available_bytes=ram_avail,
        ram_used_percent=ram_used_pct,
        cpu_count=cpus,
        cpu_load_1m=load_1m,
        cpu_load_per_core=load_per_core,
        disk_path=str(disk_path),
        disk_total_bytes=disk_total,
        disk_available_bytes=disk_avail,
        disk_used_bytes=disk_used,
        container_memory_limit_bytes=container_limit,
        container_memory_used_bytes=container_used,
        container_memory_used_percent=container_used_pct,
    )


def estimate_job_resources(
    *,
    duration_seconds: Optional[float] = None,
    source_size_bytes: Optional[int] = None,
    transcription_provider: Optional[str] = None,
    faster_whisper_model: Optional[str] = None,
) -> tuple[int, int]:
    """Estimate conservative `(required_ram_bytes, required_disk_bytes)` for a video job."""
    provider = (transcription_provider or "").strip().lower()
    model_name = (faster_whisper_model or "base").strip().lower()
    if provider in {"faster_whisper", "whisper"}:
        model_ram = _WHISPER_RAM_ESTIMATES.get(model_name, 650 * 1024 * 1024)
    else:
        model_ram = 250 * 1024 * 1024
    # FFmpeg + Python worker overhead (~350 MiB)
    required_ram = model_ram + 350 * 1024 * 1024

    # Disk: source + extracted audio + clip outputs + temp headroom.
    if source_size_bytes and source_size_bytes > 0:
        required_disk = max(
            512 * 1024 * 1024,
            int(source_size_bytes * 1.65) + 300 * 1024 * 1024,
        )
    elif duration_seconds and duration_seconds > 0:
        # Rough upper bound at ~6 MB/min audio+1080p stream sections/clips + headroom.
        approx_source = int((float(duration_seconds) / 60.0) * 18 * 1024 * 1024)
        required_disk = max(512 * 1024 * 1024, int(approx_source * 1.4) + 250 * 1024 * 1024)
    else:
        required_disk = 750 * 1024 * 1024
    return required_ram, required_disk


def check_disk_space(
    path: str | Path,
    *,
    estimated_download_bytes: Optional[int] = None,
    min_headroom_bytes: int = DEFAULT_MIN_FREE_DISK_BYTES,
) -> dict[str, Any]:
    """Check free disk space for preflight warnings and download safety."""
    total, avail, used = read_disk_usage(path)
    required = None
    if estimated_download_bytes and estimated_download_bytes > 0:
        required = int(estimated_download_bytes * 1.35) + min_headroom_bytes
    else:
        required = min_headroom_bytes

    sufficient = True if avail is None else avail >= required
    low_warning = False
    if avail is not None:
        low_warning = (not sufficient) or (avail < DEFAULT_LOW_DISK_WARNING_BYTES)

    return {
        "total_bytes": total,
        "available_bytes": avail,
        "used_bytes": used,
        "required_estimate_bytes": required,
        "sufficient": sufficient,
        "low_disk_space_warning": low_warning,
    }


def effective_available_ram_bytes(snapshot: ResourceSnapshot) -> Optional[int]:
    """Free RAM the calling container can use right now.

    The Docker host VM is shared by every service, so its available memory is
    only an upper bound. The container's cgroup also caps it, and with one
    worker holding a large render that ceiling is usually the tighter one.
    """

    candidates: list[int] = []
    if snapshot.ram_available_bytes is not None:
        candidates.append(max(0, int(snapshot.ram_available_bytes)))
    if (
        snapshot.container_memory_limit_bytes is not None
        and snapshot.container_memory_used_bytes is not None
    ):
        candidates.append(
            max(
                0,
                int(snapshot.container_memory_limit_bytes)
                - int(snapshot.container_memory_used_bytes),
            )
        )
    return min(candidates) if candidates else None


def assess_admission_headroom(
    disk_path: str | Path,
    *,
    active_jobs_count: int = 0,
    duration_seconds: Optional[float] = None,
    source_size_bytes: Optional[int] = None,
    transcription_provider: Optional[str] = None,
    faster_whisper_model: Optional[str] = None,
    min_free_ram_bytes: int = DEFAULT_MIN_FREE_RAM_BYTES,
    max_ram_usage_pct: float = DEFAULT_MAX_RAM_USAGE_PCT,
    max_load_per_core: float = DEFAULT_MAX_LOAD_PER_CORE,
    min_free_disk_bytes: int = DEFAULT_MIN_FREE_DISK_BYTES,
) -> AdmissionAssessment:
    """Decide whether a worker should start another heavy job immediately or wait."""
    snapshot = collect_resource_snapshot(disk_path)
    req_ram, req_disk = estimate_job_resources(
        duration_seconds=duration_seconds,
        source_size_bytes=source_size_bytes,
        transcription_provider=transcription_provider,
        faster_whisper_model=faster_whisper_model,
    )

    if snapshot.disk_available_bytes is not None:
        needed_disk = max(min_free_disk_bytes, req_disk)
        if snapshot.disk_available_bytes < needed_disk:
            avail_mb = snapshot.disk_available_bytes // (1024 * 1024)
            need_mb = needed_disk // (1024 * 1024)
            return AdmissionAssessment(
                admitted=False,
                reason="insufficient_disk",
                message=(
                    f"Waiting for resources: low free disk space ({avail_mb} MB available, "
                    f"~{need_mb} MB recommended before starting)."
                ),
                snapshot=snapshot,
                estimated_required_ram_bytes=req_ram,
                estimated_required_disk_bytes=req_disk,
            )

    # Always allow at least 1 active job when disk is adequate unless RAM is critically exhausted.
    # ``effective_available_ram_bytes`` respects both the shared host VM and this container's cgroup.
    available_ram = effective_available_ram_bytes(snapshot)
    if available_ram is not None:
        hard_floor = min_free_ram_bytes if active_jobs_count > 0 else max(256 * 1024 * 1024, min_free_ram_bytes // 2)
        needed_ram = req_ram if active_jobs_count > 0 else hard_floor
        if available_ram < max(hard_floor, needed_ram // (2 if active_jobs_count == 0 else 1)):
            avail_mb = available_ram // (1024 * 1024)
            return AdmissionAssessment(
                admitted=False,
                reason="memory_pressure",
                message=(
                    f"Waiting for resources: system memory pressure ({avail_mb} MB available RAM)."
                ),
                snapshot=snapshot,
                estimated_required_ram_bytes=req_ram,
                estimated_required_disk_bytes=req_disk,
            )

    if (
        active_jobs_count > 0
        and snapshot.ram_used_percent is not None
        and snapshot.ram_used_percent >= max_ram_usage_pct
    ):
        return AdmissionAssessment(
            admitted=False,
            reason="memory_pressure",
            message=(
                f"Waiting for resources: Docker host memory at {snapshot.ram_used_percent}% while "
                f"{active_jobs_count} job(s) are already running."
            ),
            snapshot=snapshot,
            estimated_required_ram_bytes=req_ram,
            estimated_required_disk_bytes=req_disk,
        )

    if (
        active_jobs_count > 0
        and snapshot.cpu_load_per_core is not None
        and snapshot.cpu_load_per_core >= max_load_per_core
    ):
        return AdmissionAssessment(
            admitted=False,
            reason="cpu_pressure",
            message=(
                f"Waiting for resources: high CPU load ({snapshot.cpu_load_1m} across "
                f"{snapshot.cpu_count} cores) while {active_jobs_count} job(s) run."
            ),
            snapshot=snapshot,
            estimated_required_ram_bytes=req_ram,
            estimated_required_disk_bytes=req_disk,
        )

    return AdmissionAssessment(
        admitted=True,
        reason=None,
        message=None,
        snapshot=snapshot,
        estimated_required_ram_bytes=req_ram,
        estimated_required_disk_bytes=req_disk,
    )


def compute_stage_timeouts(
    source_duration_seconds: Optional[float] = None,
    *,
    file_size_bytes: Optional[int] = None,
    window_count: int = 1,
    clip_count: int = 5,
    arq_job_timeout_seconds: int = 10800,
) -> dict[str, int]:
    """Compute bounded, duration- and size-aware stage timeouts aligned with ARQ ``job_timeout``.

    A 10-minute video receives a tighter budget than a 90-minute video, while never
    producing unbounded timeouts or exceeding ``arq_job_timeout_seconds``.
    """
    duration = max(60.0, float(source_duration_seconds or 0.0)) if source_duration_seconds else 600.0
    size_mb = (float(file_size_bytes) / (1024 * 1024)) if file_size_bytes and file_size_bytes > 0 else 0.0

    download_seconds = int(max(300, min(5400, round(duration * 0.75 + size_mb * 1.2 + 240))))
    transcription_seconds = int(max(300, min(7200, round(duration * 1.25 + 300))))
    windows = max(1, int(window_count or 1))
    analysis_seconds = int(max(900, min(3600, max(1, math.ceil(windows / 10)) * 450)))
    clips = max(1, int(clip_count or 1))
    render_seconds = int(max(300, min(5400, clips * 300)))
    total_job_seconds = int(
        min(
            max(1800, arq_job_timeout_seconds),
            max(1800, download_seconds + transcription_seconds + analysis_seconds + render_seconds),
        )
    )
    return {
        "download_seconds": download_seconds,
        "transcription_seconds": transcription_seconds,
        "analysis_seconds": analysis_seconds,
        "render_seconds": render_seconds,
        "total_job_seconds": total_job_seconds,
    }
