"""Unit tests for the faster-whisper (CTranslate2) transcription provider.

Verifies that faster-whisper output is normalised into the exact existing
internal transcript-cache format (words, utterances, text, millisecond
timestamps, language_code, per-word confidence) and that the provider plugs
into get_video_transcript alongside the original Whisper rollback option.
"""
from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from src.media import transcription


class _FakeWord:
    def __init__(self, word, start, end, probability):
        self.word = word
        self.start = start
        self.end = end
        self.probability = probability


class _FakeSegment:
    def __init__(self, text, start, end, words):
        self.text = text
        self.start = start
        self.end = end
        self.words = words


class _FakeInfo:
    def __init__(self, language, duration):
        self.language = language
        self.duration = duration


class _FakeModel:
    """Stand-in for faster_whisper.WhisperModel whose transcribe yields segments."""

    def __init__(self, segments, info):
        self._segments = segments
        self._info = info
        self.loaded = True

    def transcribe(self, audio, **kwargs):  # noqa: ARG002 - same signature shape
        return iter(self._segments), self._info


def _fake_transcript_data():
    words = [
        _FakeWord("Hello", 0.0, 0.5, 0.99),
        _FakeWord("world.", 0.6, 1.1, 0.97),
        _FakeWord("How", 1.4, 1.8, 0.95),
        _FakeWord("are", 1.9, 2.2, 0.96),
        _FakeWord("you?", 2.3, 2.9, 0.98),
    ]
    segments = [
        _FakeSegment("Hello world.", 0.0, 1.1, words[:2]),
        _FakeSegment("How are you?", 1.4, 2.9, words[2:]),
    ]
    info = _FakeInfo("en", 10.0)
    return segments, info


@pytest.fixture(autouse=True)
def _patch_faster_whisper(monkeypatch):
    transcription._FASTER_WHISPER_AVAILABLE = True
    segments, info = _fake_transcript_data()
    monkeypatch.setattr(
        transcription,
        "_faster_whisper",
        SimpleNamespace(WhisperModel=Mock(return_value=_FakeModel(segments, info))),
    )
    # Isolate the per-process model cache between tests.
    transcription._FASTER_WHISPER_MODEL_CACHE.clear()
    monkeypatch.setattr(
        transcription,
        "_prepare_audio_for_transcription",
        lambda video_path: video_path,
    )
    monkeypatch.setattr(transcription, "ffprobe_duration", lambda path: 10.0)
    yield
    transcription._FASTER_WHISPER_MODEL_CACHE.clear()


def test_transcribe_with_faster_whisper_normalises_to_cache_format(
    monkeypatch, tmp_path
):
    video = tmp_path / "clip.mp4"
    video.write_bytes(b"fake-video")

    progress_calls = []

    def on_progress(processed_ms, total_ms, model_name):
        progress_calls.append((processed_ms, total_ms, model_name))

    data = transcription.transcribe_with_faster_whisper(
        video,
        model_name="base",
        language=None,
        compute_type="int8",
        cpu_threads=4,
        num_workers=1,
        beam_size=1,
        condition_on_previous_text=True,
        on_progress=on_progress,
    )

    assert data["version"] == transcription.TRANSCRIPT_CACHE_SCHEMA_VERSION
    assert data["language_code"] == "en"
    assert [w["text"] for w in data["words"]] == ["Hello", "world.", "How", "are", "you?"]
    # Millisecond timestamps, matching the original Whisper cache format.
    assert data["words"][0]["start"] == 0
    assert data["words"][0]["end"] == 500
    assert data["words"][1]["start"] == 600
    assert data["words"][1]["end"] == 1100
    # Per-word confidence preserved where available.
    assert data["words"][0]["confidence"] == 0.99
    assert data["words"][4]["confidence"] == 0.98
    # One utterance per segment, each carrying its words.
    assert [u["text"] for u in data["utterances"]] == ["Hello world.", "How are you?"]
    assert len(data["utterances"][0]["words"]) == 2
    assert len(data["utterances"][1]["words"]) == 3
    assert data["utterances"][0]["speaker"] is None
    # Full text reassembled from segments.
    assert "Hello world." in data["text"] and "How are you?" in data["text"]
    # Progress was reported with real segment end timestamps.
    assert progress_calls[0][0] is None  # model-loading stage
    assert progress_calls[-1][0] == 2900  # last segment end in ms
    assert progress_calls[-1][1] == 10000  # total audio duration in ms
    assert progress_calls[-1][2] == "base"


def test_get_video_transcript_dispatches_to_faster_whisper_and_writes_cache(
    monkeypatch, tmp_path
):
    video = tmp_path / "clip.mp4"
    video.write_bytes(b"fake-video")
    segments, info = _fake_transcript_data()
    monkeypatch.setattr(
        transcription,
        "_faster_whisper",
        SimpleNamespace(WhisperModel=Mock(return_value=_FakeModel(segments, info))),
    )
    transcription._FASTER_WHISPER_MODEL_CACHE.clear()
    monkeypatch.setattr(
        transcription, "_prepare_audio_for_transcription", lambda p: p
    )
    monkeypatch.setattr(transcription, "ffprobe_duration", lambda path: 10.0)

    runtime = SimpleNamespace(
        transcription_provider="faster_whisper",
        faster_whisper_model="base",
        faster_whisper_compute_type="int8",
        faster_whisper_cpu_threads=4,
        faster_whisper_num_workers=1,
        faster_whisper_beam_size=1,
        faster_whisper_condition_on_previous_text=True,
        transcription_language="",
    )
    monkeypatch.setattr(transcription, "get_config", lambda: runtime)

    formatted = transcription.get_video_transcript(video)
    assert "Hello world." in formatted
    assert "How are you?" in formatted

    cached = transcription.load_cached_transcript_data(video)
    assert cached is not None
    assert cached["language_code"] == "en"
    assert [w["text"] for w in cached["words"]] == [
        "Hello",
        "world.",
        "How",
        "are",
        "you?",
    ]
    assert cached["words"][0]["confidence"] == 0.99
