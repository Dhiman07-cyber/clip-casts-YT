"""Carry download recovery notices and byte progress from blocking providers to task progress."""

import asyncio
import time
from contextvars import ContextVar
from dataclasses import asdict, dataclass
from enum import Enum
from typing import Any, Awaitable, Callable, Literal, Optional, TypeVar

from .utils.async_helpers import run_in_thread


class DownloadRecovery(str, Enum):
    CONNECTION = "Retrying video download with another connection..."
    AUDIO = "Recovering video audio..."
    FULL_VIDEO = "Recovering the full video download..."
    BACKUP = "Using a backup video download option..."
    ANOTHER_BACKUP = "Trying another video download recovery option..."


@dataclass(frozen=True)
class DownloadProgressMetrics:
    """Throttled byte-level progress snapshot from a downloader thread."""

    stage: str = "downloading"
    percent: Optional[float] = None
    downloaded_bytes: Optional[int] = None
    total_bytes: Optional[int] = None
    total_bytes_is_estimated: bool = True
    speed_bytes_per_sec: Optional[float] = None
    eta_seconds: Optional[int] = None
    format_label: Optional[str] = None
    quality: Optional[str] = None
    retry_count: int = 0
    recovery_status: Optional[str] = None
    resumable: bool = True
    message: Optional[str] = None

    def to_details(self) -> dict[str, Any]:
        return {k: v for k, v in asdict(self).items() if v is not None}


ErrorKind = Literal["permanent", "transient"]

_PERMANENT_ERROR_PATTERNS = (
    "video unavailable",
    "this video is unavailable",
    "private video",
    "this video is private",
    "members-only",
    "sign in to confirm your age",
    "sign in to confirm",
    "copyright",
    "removed by the uploader",
    "account associated with this video has been terminated",
    "unsupported url",
    "is not a valid url",
    "invalid youtube url",
    "drm protected",
    "this live event will begin",
    "premieres in",
    "live stream recording is not available",
)


def classify_download_error(error: Any) -> ErrorKind:
    """Distinguish permanent source/auth failures from retryable network glitches."""
    text = str(error or "").lower()
    if any(pattern in text for pattern in _PERMANENT_ERROR_PATTERNS):
        return "permanent"
    return "transient"


def _human_size(num_bytes: Optional[int]) -> Optional[str]:
    if num_bytes is None or num_bytes <= 0:
        return None
    if num_bytes >= 1024 * 1024 * 1024:
        return f"{num_bytes / (1024 * 1024 * 1024):.2f} GB"
    if num_bytes >= 1024 * 1024:
        return f"{num_bytes / (1024 * 1024):.1f} MB"
    return f"{max(1, num_bytes // 1024)} KB"


def format_download_status_message(metrics: DownloadProgressMetrics) -> str:
    """Build a concise user-facing status string without fabricating missing totals or ETAs."""
    parts = ["Downloading source video"]
    if metrics.percent is not None:
        parts.append(f"{metrics.percent:.0f}%")
    dl = _human_size(metrics.downloaded_bytes)
    tot = _human_size(metrics.total_bytes)
    if dl and tot:
        prefix = "~" if metrics.total_bytes_is_estimated else ""
        parts.append(f"({dl} / {prefix}{tot})")
    elif dl:
        parts.append(f"({dl} downloaded)")
    if metrics.speed_bytes_per_sec and metrics.speed_bytes_per_sec > 0:
        parts.append(f"at {metrics.speed_bytes_per_sec / (1024 * 1024):.1f} MB/s")
    if metrics.eta_seconds is not None and metrics.eta_seconds > 0:
        mins, secs = divmod(int(metrics.eta_seconds), 60)
        parts.append(f"~{mins}m {secs}s left" if mins else f"~{secs}s left")
    return " ".join(parts)


_listener: ContextVar[Optional[Callable[[DownloadRecovery], None]]] = ContextVar(
    "download_recovery_listener", default=None,
)
_metrics_listener: ContextVar[Optional[Callable[[DownloadProgressMetrics], None]]] = ContextVar(
    "download_metrics_listener", default=None,
)
T = TypeVar("T")
ProgressCallback = Callable[[int, str, str], Awaitable[None]]
MetricsCallback = Callable[[DownloadProgressMetrics], Awaitable[None]]


def report_download_recovery(recovery: DownloadRecovery) -> None:
    listener = _listener.get()
    if listener is not None:
        listener(recovery)


def report_download_metrics(metrics: DownloadProgressMetrics) -> None:
    listener = _metrics_listener.get()
    if listener is not None:
        listener(metrics)


def make_ytdlp_progress_hook(
    *,
    format_label: Optional[str] = None,
    quality: Optional[str] = None,
    retry_count: int = 0,
    recovery_status: Optional[str] = None,
    min_interval_seconds: float = 0.75,
) -> Callable[[dict[str, Any]], None]:
    """Return a throttled yt-dlp progress hook emitting ``DownloadProgressMetrics``."""
    last_emit = {"t": 0.0, "pct": -1}

    def hook(status: dict[str, Any]) -> None:
        state = status.get("status")
        if state not in {"downloading", "finished"}:
            return
        now = time.monotonic()
        downloaded = status.get("downloaded_bytes")
        exact_total = status.get("total_bytes")
        approx_total = status.get("total_bytes_estimate")
        total = exact_total if (isinstance(exact_total, (int, float)) and exact_total > 0) else (
            approx_total if (isinstance(approx_total, (int, float)) and approx_total > 0) else None
        )
        is_estimated = not (isinstance(exact_total, (int, float)) and exact_total > 0)

        percent: Optional[float] = None
        if state == "finished":
            percent = 100.0
        elif isinstance(downloaded, (int, float)) and total and total > 0:
            percent = min(99.9, max(0.0, (float(downloaded) / float(total)) * 100.0))

        pct_bucket = int(percent) if percent is not None else -1
        if state == "downloading":
            elapsed = now - last_emit["t"]
            if elapsed < min_interval_seconds and (pct_bucket == last_emit["pct"] or pct_bucket < 0):
                return
        last_emit["t"] = now
        last_emit["pct"] = pct_bucket

        speed = status.get("speed")
        eta = status.get("eta")
        metrics = DownloadProgressMetrics(
            stage="downloading",
            percent=round(percent, 1) if percent is not None else None,
            downloaded_bytes=int(downloaded) if isinstance(downloaded, (int, float)) else None,
            total_bytes=int(total) if total is not None else None,
            total_bytes_is_estimated=bool(is_estimated),
            speed_bytes_per_sec=float(speed) if isinstance(speed, (int, float)) and speed > 0 else None,
            eta_seconds=int(eta) if isinstance(eta, (int, float)) and eta >= 0 else None,
            format_label=format_label or status.get("info_dict", {}).get("resolution"),
            quality=quality,
            retry_count=retry_count,
            recovery_status=recovery_status,
            resumable=True,
        )
        metrics = DownloadProgressMetrics(
            stage=metrics.stage,
            percent=metrics.percent,
            downloaded_bytes=metrics.downloaded_bytes,
            total_bytes=metrics.total_bytes,
            total_bytes_is_estimated=metrics.total_bytes_is_estimated,
            speed_bytes_per_sec=metrics.speed_bytes_per_sec,
            eta_seconds=metrics.eta_seconds,
            format_label=metrics.format_label,
            quality=metrics.quality,
            retry_count=metrics.retry_count,
            recovery_status=metrics.recovery_status,
            resumable=metrics.resumable,
            message=format_download_status_message(metrics),
        )
        report_download_metrics(metrics)

    return hook


async def run_download_in_thread(
    func: Callable[..., T], *args: Any,
    progress_callback: Optional[ProgressCallback] = None,
    metrics_callback: Optional[MetricsCallback] = None,
    progress: int = 10, **kwargs: Any,
) -> T:
    """Persist notices and byte progress on the event loop while the provider runs in a thread.

    The listener belongs only to this operation. Callbacks finish before the
    next pipeline stage, and never use an async database session in a thread.
    """
    if progress_callback is None and metrics_callback is None:
        return await run_in_thread(func, *args, **kwargs)

    loop = asyncio.get_running_loop()
    updates: asyncio.Queue[Optional[DownloadRecovery | DownloadProgressMetrics]] = asyncio.Queue()
    closed = False

    def send(recovery: DownloadRecovery) -> None:
        if not closed:
            loop.call_soon_threadsafe(updates.put_nowait, recovery)

    def send_metrics(metrics: DownloadProgressMetrics) -> None:
        if not closed:
            loop.call_soon_threadsafe(updates.put_nowait, metrics)

    def execute() -> T:
        token = _listener.set(send)
        metrics_token = _metrics_listener.set(send_metrics)
        try:
            return func(*args, **kwargs)
        finally:
            _metrics_listener.reset(metrics_token)
            _listener.reset(token)

    operation = asyncio.create_task(run_in_thread(execute))
    # Thread notices are queued before the operation's completion callback.
    operation.add_done_callback(lambda _: updates.put_nowait(None))
    previous = None
    try:
        while (item := await updates.get()) is not None:
            if isinstance(item, DownloadRecovery):
                if item != previous and progress_callback is not None:
                    await progress_callback(progress, item.value, "processing")
                    previous = item
            elif isinstance(item, DownloadProgressMetrics) and metrics_callback is not None:
                await metrics_callback(item)
        return await operation
    finally:
        closed = True
        if not operation.done():
            operation.cancel()
        await asyncio.gather(operation, return_exceptions=True)
