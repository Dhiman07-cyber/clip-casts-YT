"""Unit tests for custom_clips parsing, AI mode routing, enrichment, and exact_bounds rendering."""

import asyncio
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from src import ai
from src.custom_clips import (
    CustomClipError,
    custom_clips_fingerprint,
    parse_ai_mode,
    parse_custom_clips,
    parse_timestamp_seconds,
    validate_custom_clips_against_duration,
)
from src.media.render_ranges import resolve_render_ranges


def test_parse_timestamp_seconds_supports_numbers_and_clock_strings():
    assert parse_timestamp_seconds(2, "start") == 2.0
    assert parse_timestamp_seconds("0:30", "end") == 30.0
    assert parse_timestamp_seconds("01:02:05", "end") == 3725.0
    with pytest.raises(CustomClipError):
        parse_timestamp_seconds(-5, "start")
    with pytest.raises(CustomClipError):
        parse_timestamp_seconds("0:99", "end")


def test_parse_custom_clips_and_ai_mode_validation():
    assert parse_ai_mode(None) == "backend"
    assert parse_ai_mode("External") == "external"
    with pytest.raises(CustomClipError):
        parse_ai_mode("unknown")

    clips = parse_custom_clips(
        [
            {"start_seconds": 2, "end_seconds": 30},
            {
                "start_time": "0:45",
                "end_time": "1:15",
                "hook_title": "Why silence wins",
                "virality_score": 84,
                "hook_type": "statement",
                "relevance_score": 92,
            },
        ]
    )
    assert len(clips) == 2
    assert clips[0] == {"start_seconds": 2.0, "end_seconds": 30.0}
    assert clips[1]["hook_title"] == "Why silence wins"
    assert clips[1]["virality_score"] == 84
    assert clips[1]["hook_score"] == 21
    assert clips[1]["relevance_score"] == 0.92

    validated = validate_custom_clips_against_duration(clips, 75.5)
    assert validated[1]["end_seconds"] == 75.0
    with pytest.raises(CustomClipError):
        validate_custom_clips_against_duration([{"start_seconds": 90.0, "end_seconds": 110.0}], 75.0)

    fp1 = custom_clips_fingerprint(clips, "backend")
    fp2 = custom_clips_fingerprint(clips, "external")
    assert fp1 != fp2


def test_enrich_custom_segments_preserves_timings_and_falls_back_cleanly(monkeypatch):
    segments = [
        {"start_time": "00:02", "end_time": "00:30", "text": "We lost 90% of users on day one."},
        {
            "start_time": "00:45",
            "end_time": "01:15",
            "text": "Here is how we fixed retention.",
            "hook_title": "Custom user title",
        },
    ]

    mock_output = ai.CustomClipEnrichmentResult(
        clips=[
            ai.CustomClipEnrichment(
                clip_index=0,
                hook_title="Why 90% of users left on day one",
                relevance_score=0.91,
                reasoning="Strong concrete stat hook.",
                virality=ai.ViralityAnalysis(
                    hook_score=24,
                    engagement_score=21,
                    value_score=22,
                    shareability_score=20,
                    total_score=87,
                    hook_type="statistic",
                    virality_reasoning="High curiosity numeric opening.",
                ),
            ),
            ai.CustomClipEnrichment(
                clip_index=1,
                hook_title="Ignored because user supplied one",
                relevance_score=0.82,
                reasoning="Clear payoff.",
            ),
        ],
        summary="Retention turnaround",
        key_topics=["retention", "growth"],
    )
    monkeypatch.setattr(ai, "get_custom_clip_enrichment_agent", lambda: object())
    monkeypatch.setattr(
        ai,
        "_run_transcript_analysis",
        AsyncMock(return_value=SimpleNamespace(output=mock_output)),
    )

    enriched, summary, topics = asyncio.run(ai.enrich_custom_segments(segments))
    assert summary == "Retention turnaround"
    assert topics == ["retention", "growth"]
    assert enriched[0]["start_time"] == "00:02"
    assert enriched[0]["end_time"] == "00:30"
    assert enriched[0]["hook_title"] == "Why 90% of users left on day one"
    assert enriched[0]["virality_score"] == 87
    assert enriched[1]["hook_title"] == "Custom user title"

    # Graceful fallback when LLM raises
    monkeypatch.setattr(ai, "get_custom_clip_enrichment_agent", lambda: (_ for _ in ()).throw(RuntimeError("no key")))
    fallback_segs, _, _ = asyncio.run(ai.enrich_custom_segments(segments))
    assert len(fallback_segs) == 2
    assert fallback_segs[0]["start_time"] == "00:02"


def test_resolve_render_ranges_exact_bounds_does_not_extend(monkeypatch, tmp_path):
    video = tmp_path / "source.mp4"
    video.write_bytes(b"fake")
    monkeypatch.setattr(
        "src.media.render_ranges.build_keep_ranges_from_source_ranges",
        lambda *_a, **_kw: [(2.0, 30.0)],
    )
    called_extend = {"called": False}

    def _fail_if_extended(*_a, **_kw):
        called_extend["called"] = True
        return [(2.0, 42.0)]

    monkeypatch.setattr("src.media.render_ranges.extend_keep_ranges_to_sentence_boundary", _fail_if_extended)
    monkeypatch.setattr("src.media.render_ranges.keep_ranges_transcript_text", lambda *_a, **_kw: "Exact speech")

    res = resolve_render_ranges(
        video,
        {
            "start_time": "00:02",
            "end_time": "00:30",
            "source_ranges": [[2.0, 30.0]],
            "exact_bounds": True,
            "text": "",
        },
        None,
        60.0,
    )
    assert not called_extend["called"]
    assert res.keep_ranges == [(2.0, 30.0)]
    assert res.text == "Exact speech"
