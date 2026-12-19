"""Phase 10 unit tests for optional caption generation guidelines & ASS validation."""

import pytest

from src import ai
from src.caption_guidelines import (
    get_hook_caption_guidance,
    load_caption_guidelines,
    reset_caption_guidelines_cache,
    resolve_effective_caption_template,
)
from src.config import Config
from src.media.captions import validate_and_clean_ass_events


def test_optional_caption_guidelines_loads_caches_and_falls_back(tmp_path):
    reset_caption_guidelines_cache()

    # 1. Missing file never crashes and falls back cleanly
    cfg_missing = Config()
    cfg_missing.caption_guidelines_enabled = True
    cfg_missing.caption_guidelines_path = str(tmp_path / "does-not-exist.md")
    missing_bundle = load_caption_guidelines(cfg_missing)
    assert missing_bundle.loaded is False
    assert get_hook_caption_guidance(cfg_missing) is None

    # 2. Disabled setting never reads file even when present
    md_file = tmp_path / "CAPTION_GENERATION_GUIDELINES.md"
    md_file.write_text(
        "# Optional Guide\n\n## 4. Opening hook / editorial overlay\n- Keep hook faithful.\n",
        encoding="utf-8",
    )
    cfg_off = Config()
    cfg_off.caption_guidelines_enabled = False
    cfg_off.caption_guidelines_path = str(md_file)
    assert load_caption_guidelines(cfg_off).loaded is False
    assert get_hook_caption_guidance(cfg_off) is None

    # 3. Enabled + existing file loads once and caches across calls unless mtime changes
    cfg_on = Config()
    cfg_on.caption_guidelines_enabled = True
    cfg_on.caption_guidelines_path = str(md_file)
    first = load_caption_guidelines(cfg_on)
    second = load_caption_guidelines(cfg_on)
    assert first.loaded is True
    assert first is second
    assert "Keep hook faithful." in first.hook_prompt_excerpt

    # 4. Explicit user template and disabled subtitles are always respected
    assert (
        resolve_effective_caption_template("hormozi", add_subtitles=True, suggested_template="minimal")
        == "hormozi"
    )
    assert (
        resolve_effective_caption_template("default", add_subtitles=False, suggested_template="minimal")
        == "default"
    )
    assert (
        resolve_effective_caption_template(None, add_subtitles=True, suggested_template="minimal")
        == "minimal"
    )


def test_golden_prompt_unchanged_without_caption_guidance_and_bounds_ass_events():
    base_prompt = ai.build_transcript_analysis_prompt("[00:00 - 00:10] Hello world.")
    guided_prompt = ai.build_transcript_analysis_prompt(
        "[00:00 - 00:10] Hello world.",
        caption_guidance="Keep hook grounded and concise.",
    )
    assert "Keep hook grounded" not in base_prompt
    assert "Keep hook grounded and concise." in guided_prompt
    assert guided_prompt.split("Transcript:")[1].strip() == "[00:00 - 00:10] Hello world."

    events = [
        "Dialogue: 0,0:00:01.00,0:00:00.50,Default,,0,0,0,,{\\pos(540,1400)}Hello",
        "Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,{\\pos(540,1400)}Duplicate line",
        "Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,{\\pos(540,1400)}Duplicate line",
        "Dialogue: 0,0:00:02.00,0:00:04.00,Default,,0,0,0,,{\\pos(1200,1850)}Offscreen",
    ]
    cleaned, warnings = validate_and_clean_ass_events(
        events, video_width=1080, video_height=1920, clip_duration=10.0
    )
    assert len(cleaned) == 3  # Duplicate removed cleanly
    assert any("zero/negative duration" in w for w in warnings)
    assert any("Duplicate" in w or "duplicate" in w for w in warnings)
    assert any("outside 1080x1920 frame" in w for w in warnings)
