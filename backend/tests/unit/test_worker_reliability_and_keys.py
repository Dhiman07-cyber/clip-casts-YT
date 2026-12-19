from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest

from src.ai import build_transcript_analysis_prompt
from src.repositories.api_key_repository import ApiKeyRepository
from src.workers import healthcheck


async def test_revoke_api_key_deletes_row_and_list_excludes_revoked():
    result = MagicMock()
    result.fetchone.return_value = SimpleNamespace(id="key-1")
    db = SimpleNamespace(execute=AsyncMock(return_value=result), commit=AsyncMock())

    deleted = await ApiKeyRepository.revoke_api_key(db, "user-1", "key-1")
    assert deleted is True
    sql_text = str(db.execute.await_args.args[0])
    assert "DELETE FROM api_keys" in sql_text
    db.commit.assert_awaited_once()

    list_result = MagicMock()
    list_result.fetchall.return_value = []
    db_list = SimpleNamespace(execute=AsyncMock(return_value=list_result))
    await ApiKeyRepository.list_api_keys(db_list, "user-1")
    list_sql = str(db_list.execute.await_args.args[0])
    assert "revoked_at IS NULL" in list_sql


def test_build_prompt_honors_explicit_small_and_medium_max_clips():
    sample_transcript = "[00:00 - 00:30] Hello world " * 40
    prompt_3 = build_transcript_analysis_prompt(sample_transcript, max_clips=3)
    assert "3-6 most engaging" in prompt_3

    prompt_5 = build_transcript_analysis_prompt(sample_transcript, max_clips=5)
    assert "5-8 most engaging" in prompt_5

    prompt_10 = build_transcript_analysis_prompt(sample_transcript, max_clips=10)
    assert "10-13 most engaging" in prompt_10


def test_lightweight_healthcheck_reads_redis_key(monkeypatch):
    class FakeRedis:
        def __init__(self, payload):
            self.payload = payload
            self.closed = False
            self.last_key = None

        def get(self, key):
            self.last_key = key
            return self.payload

        def close(self):
            self.closed = True

    ok_client = FakeRedis(b"Dec-13 13:01:04 j_complete=0")
    monkeypatch.setattr(healthcheck.redis, "Redis", lambda **_kw: ok_client)
    assert healthcheck.check_worker_health("clipscast_tasks") == 0
    assert ok_client.last_key == "clipscast_tasks:health-check"
    assert ok_client.closed is True

    miss_client = FakeRedis(None)
    monkeypatch.setattr(healthcheck.redis, "Redis", lambda **_kw: miss_client)
    assert healthcheck.check_worker_health("clipscast_ai") == 1
    assert miss_client.last_key == "clipscast_ai:health-check"
