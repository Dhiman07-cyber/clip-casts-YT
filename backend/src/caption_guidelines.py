"""Optional, cached caption & hook-title editorial guidelines loader.

Loads ``docs/optional/CAPTION_GENERATION_GUIDELINES.md`` (or ``CAPTION_GUIDELINES_PATH``)
only when ``CAPTION_GUIDELINES_ENABLED`` is true and the file exists. Never fails jobs if
the file is absent/unreadable, caches parsed guidance in memory across calls, triggers
zero additional LLM requests, and never overrides explicit user template/subtitle choices.
"""

from __future__ import annotations

import logging
import os
import re
import threading
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Optional, Tuple

logger = logging.getLogger(__name__)

_REPO_ROOT = Path(__file__).resolve().parents[2]
_DEFAULT_GUIDELINES_PATH = "docs/optional/CAPTION_GENERATION_GUIDELINES.md"
_MAX_PROMPT_EXCERPT_CHARS = 700
_CACHE_LOCK = threading.Lock()
_CACHE_ENTRY: Optional[Tuple[str, bool, float, int, "CaptionGuidelinesBundle"]] = None


@dataclass(frozen=True)
class CaptionGuidelinesBundle:
    """Cached parsed editorial guidance from the optional Markdown file."""

    enabled: bool
    loaded: bool
    path: Optional[str]
    raw_text: str
    hook_prompt_excerpt: str


def _resolve_guidelines_path(raw_path: Optional[str]) -> Optional[Path]:
    candidate = (raw_path or "").strip() or _DEFAULT_GUIDELINES_PATH
    path = Path(candidate)
    if path.is_absolute():
        return path
    cwd_path = Path.cwd() / path
    if cwd_path.is_file():
        return cwd_path
    repo_path = _REPO_ROOT / path
    if repo_path.is_file():
        return repo_path
    return repo_path


def _extract_editorial_excerpt(markdown_text: str) -> str:
    """Extract only safe editorial caption/hook guidance (non-executable bounded summary)."""
    cleaned_lines = []
    for raw_line in markdown_text.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("---"):
            continue
        # Drop Markdown structural markers while keeping concise editorial guidance
        line = re.sub(r"^#{1,6}\s*", "", line)
        line = re.sub(r"\*\*([^*]+)\*\*", r"\1", line)
        cleaned_lines.append(line)

    # Prefer section 4 (Opening Hook) + key accuracy bullets rather than injecting
    # unrelated documentation text into prompts.
    selected: list[str] = []
    in_hook_section = False
    for line in cleaned_lines:
        lower = line.lower()
        if lower.startswith("4. opening hook") or "hook / editorial overlay" in lower:
            in_hook_section = True
            selected.append(line)
            continue
        if in_hook_section:
            if re.match(r"^\d+\.\s", line):
                in_hook_section = False
            else:
                selected.append(line)
                continue
        if any(
            kw in lower
            for kw in (
                "spoken-word subtitles",
                "opening hook",
                "accuracy over clever",
                "preserve what the speaker",
            )
        ):
            selected.append(line)

    body = "\n".join(selected or cleaned_lines[:10]).strip()
    if len(body) > _MAX_PROMPT_EXCERPT_CHARS:
        body = body[: _MAX_PROMPT_EXCERPT_CHARS - 3].rstrip() + "..."
    return body


def load_caption_guidelines(config: Any = None) -> CaptionGuidelinesBundle:
    """Return cached caption guidelines if enabled and present; otherwise clean fallback."""
    global _CACHE_ENTRY

    if config is not None:
        enabled = bool(getattr(config, "caption_guidelines_enabled", True))
        raw_path = getattr(config, "caption_guidelines_path", None)
    else:
        enabled = os.getenv("CAPTION_GUIDELINES_ENABLED", "true").strip().lower() not in {
            "0",
            "false",
            "no",
            "off",
        }
        raw_path = os.getenv("CAPTION_GUIDELINES_PATH", _DEFAULT_GUIDELINES_PATH)

    if not enabled:
        return CaptionGuidelinesBundle(
            enabled=False,
            loaded=False,
            path=None,
            raw_text="",
            hook_prompt_excerpt="",
        )

    resolved = _resolve_guidelines_path(raw_path)
    if resolved is None or not resolved.is_file():
        return CaptionGuidelinesBundle(
            enabled=True,
            loaded=False,
            path=str(resolved) if resolved else None,
            raw_text="",
            hook_prompt_excerpt="",
        )

    try:
        stat = resolved.stat()
    except OSError:
        return CaptionGuidelinesBundle(
            enabled=True,
            loaded=False,
            path=str(resolved),
            raw_text="",
            hook_prompt_excerpt="",
        )

    cache_key = (str(resolved), True, float(stat.st_mtime), int(stat.st_size))
    with _CACHE_LOCK:
        if _CACHE_ENTRY is not None and _CACHE_ENTRY[:4] == cache_key:
            return _CACHE_ENTRY[4]
        try:
            text = resolved.read_text(encoding="utf-8", errors="ignore").strip()
        except OSError as exc:
            logger.debug("Optional caption guidelines file unreadable (%s); using built-in defaults", exc)
            return CaptionGuidelinesBundle(
                enabled=True,
                loaded=False,
                path=str(resolved),
                raw_text="",
                hook_prompt_excerpt="",
            )

        excerpt = _extract_editorial_excerpt(text)
        bundle = CaptionGuidelinesBundle(
            enabled=True,
            loaded=bool(text),
            path=str(resolved),
            raw_text=text,
            hook_prompt_excerpt=excerpt,
        )
        _CACHE_ENTRY = (*cache_key, bundle)
        return bundle


def get_hook_caption_guidance(config: Any = None) -> Optional[str]:
    """Return compact editorial hook-title/caption note when optional guide is active."""
    bundle = load_caption_guidelines(config)
    if not bundle.loaded or not bundle.hook_prompt_excerpt:
        return None
    return bundle.hook_prompt_excerpt


def resolve_effective_caption_template(
    explicit_template: Optional[str],
    *,
    add_subtitles: bool,
    suggested_template: Optional[str] = None,
) -> Optional[str]:
    """Never override explicit template selections or disabled subtitle settings."""
    if not add_subtitles:
        return explicit_template
    if explicit_template and str(explicit_template).strip():
        return str(explicit_template).strip()
    return suggested_template or "default"


def reset_caption_guidelines_cache() -> None:
    """Clear in-memory guidelines cache (intended for tests)."""
    global _CACHE_ENTRY
    with _CACHE_LOCK:
        _CACHE_ENTRY = None
