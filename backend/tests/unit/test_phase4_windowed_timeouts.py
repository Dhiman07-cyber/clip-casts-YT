from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest

from src import ai as ai_mod
from src.media.transcription import load_cached_transcript_data, validate_transcript_data
from src.workers.resources import compute_stage_timeouts


def test_compute_stage_timeouts_scales_with_duration_and_respects_arq_limit():
    short = compute_stage_timeouts(600, window_count=1, clip_count=3)
    long_vid = compute_stage_timeouts(5400, file_size_bytes=2 * 1024 * 1024 * 1024, window_count=12, clip_count=10)

    assert short["download_seconds"] < long_vid["download_seconds"]
    assert short["transcription_seconds"] < long_vid["transcription_seconds"]
    assert short["analysis_seconds"] <= long_vid["analysis_seconds"]
    assert short["total_job_seconds"] <= 10800
    assert long_vid["total_job_seconds"] <= 10800


def test_validate_transcript_data_rejects_corrupt_or_unordered_timings(tmp_path):
    assert not validate_transcript_data(None)
    assert not validate_transcript_data({"words": [], "utterances": [], "text": ""})
    assert not validate_transcript_data(
        {
            "words": [
                {"text": "later", "start": 20000, "end": 20500},
                {"text": "much-earlier", "start": 1000, "end": 1500},
            ],
            "utterances": [],
            "text": "later much-earlier",
        }
    )

    valid_payload = {
        "version": 1,
        "words": [
            {"text": "Hello", "start": 100, "end": 400},
            {"text": "world", "start": 450, "end": 900},
        ],
        "utterances": [],
        "text": "Hello world",
    }
    assert validate_transcript_data(valid_payload)

    video = tmp_path / "demo.mp4"
    video.write_bytes(b"mp4")
    cache_path = video.with_suffix(".transcript_cache.json")
    cache_path.write_text('{"words": [{"text": "bad", "start": 10000, "end": 9000}]}', encoding="utf-8")
    assert load_cached_transcript_data(video) is None


@pytest.mark.asyncio
async def test_analyze_transcript_windows_reuses_completed_windows_and_checkpoints_new_ones(monkeypatch):
    windows = [
        {"start": 0, "end": 720, "transcript": "[00:00-00:30] First window speech."},
        {"start": 600, "end": 1320, "transcript": "[10:00-10:30] Second window speech."},
    ]
    seg1 = ai_mod.TranscriptSegment(
        start_time="00:05",
        end_time="00:25",
        text="First window speech segment words here",
        relevance_score=0.9,
        reasoning="Strong opening",
    )
    seg2 = ai_mod.TranscriptSegment(
        start_time="10:05",
        end_time="10:25",
        text="Second window speech segment words here",
        relevance_score=0.85,
        reasoning="Follow up point",
    )
    cached_windows = {
        "0:720": ai_mod.TranscriptAnalysis(
            most_relevant_segments=[seg1],
            summary="Window 1 summary",
            key_topics=["opening"],
        ).model_dump()
    }

    called_prompts = []

    async def fake_run(_agent, prompt, timeout_seconds=None):
        called_prompts.append(prompt)
        return SimpleNamespace(
            output=ai_mod.TranscriptAnalysis(
                most_relevant_segments=[seg2],
                summary="Window 2 summary",
                key_topics=["second"],
            )
        )

    monkeypatch.setattr(ai_mod, "_run_transcript_analysis", fake_run)

    saved = {}

    async def on_complete(w_key, payload):
        saved[w_key] = payload

    analyses = await ai_mod._analyze_transcript_windows(
        agent=object(),
        windows=windows,
        clip_signals=None,
        cached_windows=cached_windows,
        on_window_complete=on_complete,
    )

    assert len(analyses) == 2
    # Only the uncached second window called the model!
    assert len(called_prompts) == 1
    assert "Second window speech" in called_prompts[0]
    assert "600:1320" in saved
    assert analyses[1].most_relevant_segments[0].start_time == "10:05"


@pytest.mark.asyncio
async def test_analyze_transcript_windows_retries_failed_window_transiently(monkeypatch):
    windows = [
        {"start": 0, "end": 720, "transcript": "[00:00-00:30] First window speech."},
    ]
    seg = ai_mod.TranscriptSegment(
        start_time="00:05",
        end_time="00:25",
        text="First window speech segment words here",
        relevance_score=0.9,
        reasoning="Strong opening",
    )

    attempts = 0

    async def flaky_run(_agent, _prompt, timeout_seconds=None):
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            raise httpx.ReadTimeout("temporary timeout")
        return SimpleNamespace(
            output=ai_mod.TranscriptAnalysis(
                most_relevant_segments=[seg],
                summary="Recovered window",
                key_topics=["recovered"],
            )
        )

    monkeypatch.setattr(ai_mod, "_run_transcript_analysis", flaky_run)
    monkeypatch.setattr(ai_mod.asyncio, "sleep", AsyncMock())

    analyses = await ai_mod._analyze_transcript_windows(
        agent=object(),
        windows=windows,
        clip_signals=None,
    )
    assert attempts == 2
    assert len(analyses) == 1

