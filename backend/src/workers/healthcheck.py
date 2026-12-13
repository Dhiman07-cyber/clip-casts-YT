"""Lightweight Redis healthcheck for arq workers without importing heavy ML/CV stacks."""

from __future__ import annotations

import os
import sys

import redis


def check_worker_health(queue_name: str) -> int:
    host = (os.getenv("REDIS_HOST") or "redis").strip()
    port = int(os.getenv("REDIS_PORT") or "6379")
    password = (os.getenv("REDIS_PASSWORD") or "").strip() or None
    key = f"{queue_name}:health-check"

    client = redis.Redis(
        host=host,
        port=port,
        password=password,
        db=0,
        socket_connect_timeout=4,
        socket_timeout=4,
    )
    try:
        value = client.get(key)
    finally:
        client.close()

    if not value:
        print(f"Health check failed: {key} missing or expired", file=sys.stderr)
        return 1
    return 0


def main() -> int:
    queue_name = sys.argv[1] if len(sys.argv) > 1 and sys.argv[1].strip() else "clipscast_tasks"
    return check_worker_health(queue_name)


if __name__ == "__main__":
    raise SystemExit(main())
