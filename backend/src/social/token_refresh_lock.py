"""Serialized YouTube OAuth token refresh across concurrent requests and workers."""

from __future__ import annotations

from contextlib import asynccontextmanager
from typing import AsyncIterator

from sqlalchemy import text

from ..repositories.session_lock_connection import session_lock_connection

# Advisory-lock namespace dedicated to YouTube token refreshes. The key includes
# the social account ID so refreshes for different channels do not wait on each
# other, while two requests for the same channel serialize cleanly.
YOUTUBE_REFRESH_LOCK_NAMESPACE = 113465


@asynccontextmanager
async def youtube_token_refresh_lock(db, account_id: str) -> AsyncIterator[None]:
    """Hold a session advisory lock on a dedicated connection for one account."""
    async with session_lock_connection(db) as connection:
        await connection.execute(
            text(
                "SELECT pg_advisory_lock(hashtextextended(:key, :namespace))"
            ),
            {
                "key": f"youtube-oauth-refresh:{account_id}",
                "namespace": YOUTUBE_REFRESH_LOCK_NAMESPACE,
            },
        )
        await connection.commit()
        yield
