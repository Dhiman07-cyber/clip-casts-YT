"""Maintenance jobs on their own queue.

Video renders share a few CPU slots and can run for hours. Cron jobs used to
be appended to that same queue, so a busy worker accumulated one new copy of
each schedule every time it came due. This worker drains ``clipscast_cron``
only. Each schedule uses one stable job id: while that job is queued or
running, arq refuses another copy.

The worker container starts this process next to the video worker. The
optional ``cron-worker`` Compose service (profile ``cron``) is the same
process on its own; set ``EMBED_CRON_WORKER=0`` on the video worker when
using it.

Run it on the machine that hosts the API. Uploads and user fonts are written
to that machine's disk first, and ``copy_pending_uploads`` and
``cleanup_media`` are what move the leftovers into object storage. A video
worker on another machine sets ``EMBED_CRON_WORKER=0`` and keeps its own disk
tidy with ``maintain_local_scratch``.
"""

import os

os.environ["CLIPSCAST_SERVICE"] = "cron-worker"

from arq import cron  # noqa: E402

from ..config import Config  # noqa: E402
from ..observability import configure_logging  # noqa: E402
from ..feedback.delivery import deliver_feedback_webhooks  # noqa: E402
from .media_cleanup import cleanup_media, copy_pending_uploads, sweep_orphaned_media  # noqa: E402
from .redis_settings import arq_redis_settings, on_arq_startup  # noqa: E402
from .media_replication import check_media_storage, replicate_pending_media  # noqa: E402
from .maintenance import (  # noqa: E402
    advance_live_sessions,
    dispatch_scheduled_social_posts,
    enforce_youtube_data_retention,
    refresh_social_metrics,
    sync_youtube_publications,
    unlock_paid_previews,
)
from .watchdog import sweep_stalled_tasks  # noqa: E402

configure_logging()

CRON_QUEUE_NAME = "clipscast_cron"


def scheduled(coroutine, **kwargs):
    """One pending job per cron function, across every schedule tick."""
    name = f"cron:{coroutine.__name__}"
    return cron(coroutine, name=name, job_id=name, unique=True, **kwargs)


class CronWorkerSettings:
    config = Config()
    functions = []
    queue_name = CRON_QUEUE_NAME
    redis_settings = arq_redis_settings(config)
    on_startup = on_arq_startup
    max_jobs = 4
    max_tries = 1
    job_timeout = 3600
    health_check_interval = 30
    cron_jobs = [
        scheduled(
            sweep_stalled_tasks,
            minute={2, 7, 12, 17, 22, 27, 32, 37, 42, 47, 52, 57},
            second=15,
            timeout=120,
        ),
        scheduled(
            cleanup_media,
            minute={0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55},
            run_at_startup=True,
        ),
        scheduled(sweep_orphaned_media, hour={0, 6, 12, 18}, minute=15),
    ]

    if config.media_storage == "s3" or config.media_failover_enabled:
        cron_jobs.extend([
            scheduled(check_media_storage, second=20, run_at_startup=True, timeout=120),
            scheduled(replicate_pending_media, second=40, run_at_startup=True, timeout=1800),
            scheduled(copy_pending_uploads, second=10, run_at_startup=True, timeout=1800),
        ])

    if config.monetization_enabled:
        cron_jobs.append(scheduled(unlock_paid_previews, second=25, timeout=300))

    if config.hermes_feedback_webhook_url:
        cron_jobs.append(scheduled(deliver_feedback_webhooks, second=50, timeout=600))

    if config.live_clipping_platforms:
        cron_jobs.append(scheduled(advance_live_sessions, minute=set(range(0, 60, 2)), second=35, timeout=900))

    # Social / YouTube publishing crons: run every 2 minutes when configured, else every 10 minutes.
    _has_social = bool(
        config.youtube_google_client_id
        or config.tiktok_client_key
        or config.instagram_app_id
        or os.getenv("SOCIAL_PUBLISHING_ACCESS", "off").strip().lower() != "off"
    )
    _social_minutes = set(range(0, 60, 2)) if _has_social else {0, 10, 20, 30, 40, 50}
    cron_jobs.extend([
        scheduled(dispatch_scheduled_social_posts, minute=_social_minutes, second=0, timeout=300),
        scheduled(sync_youtube_publications, minute=_social_minutes, second=15, timeout=300),
        scheduled(refresh_social_metrics, minute=7, second=0, timeout=1800),
    ])
    if config.youtube_data_retention_enabled:
        cron_jobs.append(scheduled(enforce_youtube_data_retention, minute=37, second=0, timeout=3000))
