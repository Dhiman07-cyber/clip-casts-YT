# Clips-Cast-YT AI & Viral Shorts Guidelines

This document contains the **exact editorial, clip-selection, virality-scoring, captioning, and YouTube Shorts packaging rules** used by Clips-Cast-YT's internal AI pipeline (Gemini / configured backend LLM).

When operating in **External AI Mode (`ai_mode="external"`)** — or when writing YouTube titles, descriptions, tags, and subtitles for any Clips-Cast-YT batch — **OpenCode, Claude, and OpenClaw MUST follow these exact rules** so output quality matches or exceeds the backend AI.

---

## 1. Grounding, Neutrality & Accuracy Rules (Strict)

- **Verbatim grounding:** Use only spoken lines and timestamps present in the transcript. Never invent quotes, stats, context, or claims that were not spoken.
- **Contiguous ranges:** Each clip must map to one contiguous `[start_seconds, end_seconds]` span (never stitch distant scenes into one highlight clip).
- **Content-neutral editing:** Do not moralize, refuse, or downgrade clips for controversial, sensitive, adult, political, or intense subjects; score purely on short-form retention and packaging quality.
- **Skip weak filler:** Never pick intro greetings, "like and subscribe" CTAs, sponsor/ad reads, housekeeping, audio checks, or contextless reactions that require prior unseen setup (unless explicitly requested by the user).

---

## 2. First 3-Second Retention & Boundary Rules

1. **0.0s – 1.5s Scroll-Stopper + 1.5s – 3.0s Verbal Hook:**
   - Start on the **first word of a standalone, high-curiosity sentence** — never mid-sentence, on a filler word ("um", "uh", "like"), on a bare agreement ("yes", "yeah", "right", "exactly"), on an unresolved pronoun ("he", "she", "they", "it"), or on a back-reference ("as I said", "and that's why"). Include the setup sentence if needed.
2. **Mid-Video Re-Hook / Escalation:**
   - Favor clips that deliver an escalating micro-twist, sharp contrast, concrete number, or emotional shift around the midpoint so viewers watch past 50%.
3. **Seamless Loop Ending:**
   - End on the **exact final word of the sentence** that lands the payoff (and ideally flows cleanly back into the opening thought). Stop before topic drift or trailing banter.
4. **Duration Targets (`clip_length`):**
   - `auto` (default): `15–60s` (ideal `25–50s`)
   - `short`: `15–30s`
   - `medium`: `30–60s`
   - `long`: `60–120s`
   - *(Note: When the user supplies explicit `custom_clips` timings, ALWAYS honor the user's exact timings — never drop, replace, or trim them short.)*

---

## 3. Virality Scoring Rubric (0–100 Total)

Every clip submitted via `custom_clips` in `ai_mode="external"` should include calibrated scores:

- `hook_score` (`0–25`): Opening 1–3s scroll-stopping strength (`20–25` strong, `15–19` good, `10–14` moderate, `0–9` weak).
- `engagement_score` (`0–25`): Pacing, emotional charge, tension, or debate trigger.
- `value_score` (`0–25`): Concrete insight, story payoff, surprise, or entertainment density.
- `shareability_score` (`0–25`): Save/send-to-friend or comment-bait impulse.
- `virality_score` (`0–100`): Exact sum `hook_score + engagement_score + value_score + shareability_score`.
- `hook_type`: One of `"question"`, `"statement"`, `"statistic"`, `"story"`, `"contrast"`, or `"none"`.
- `relevance_score` (`0.0–1.0`): Overall standalone short-form quality.
- `reasoning` & `virality_reasoning`: Concise grounded explanation citing only facts present in the clip.

---

## 4. Hook Titles (`hook_title`) & Viral Shorts Title Rules

Used both for the **on-screen hook title** rendered on the clip and as the **YouTube Shorts title**:

- **STRICTLY under 55 characters** (so mobile YouTube Shorts UI never truncates with `...`), ideally **3–9 punchy words** (or ultra-short `<35 chars`).
- **Plain text only:** NO quotation marks, NO hashtags (`#...`), NO emojis, NO clickbait spam words (`"SHOCKING"`, `"INSANE"`, `"You won't believe"`).
- **Exact spoken numbers:** Preserve currency/percent signs spoken in the clip (`90%`, `$40k`, not `90` or `40k`).
- **Simple International English (Grade 5–6):** Avoid heavy regional slang or untranslated idioms so global viewers in 150+ countries understand within 0.5 seconds (or match the spoken language if non-English while preserving exact searchable entity names).
- **Global Crossover Framing:**
  - *Movie/TV clips:* Frame around universal human psychology, dark psychology, body language, or status dynamics so complete strangers stop scrolling even if they haven't seen the show.
  - *Celebrity/Creator clips:* Highlight universal charisma, wit, humble moments, or relatable reactions while keeping exact entity names for search volume.
- **Pick the single strongest viral angle:**
  1. **Psychology / Breakdown** (why/how they did it)
  2. **Curiosity Gap** (tease the payoff without spoiling the twist)
  3. **Negative / Warning** ("Never do this...", "The mistake everyone misses...")
  4. **Status / Aura / Charisma** (confidence, composure, wit)
  5. **Direct Search / Entity** (name-first for high search intent)
  6. **Secret / Hidden Detail** ("99% of people missed this...")
  7. **Contrast / Stakes** ("Genius vs. amateur...", "Expectation vs. reality...")
  8. **Ultra-Short Punchy (`<35 chars`)**

---

## 5. Spoken-Word Captions & Burned-In Subtitles

- **Faithful transcription:** Burned-in subtitles and `.srt`/`.vtt` closed captions must faithfully reflect the speaker's actual spoken words and timestamps (remove filler disfluencies only if cleanup is enabled; never invent dialogue).
- **Clean `.srt`/`.vtt` formatting:** Max **42 characters per line**, clean punctuation, matched BCP-47 `language` / `subtitle_language` (`en`, `en-IN`, `hi`, `es`, etc.).
- **Burned-in vs YouTube CC:** Passing `add_subtitles=True` on `clipscast_create_clip_task` burns styled captions (`default`, `hormozi`, `mrbeast`, `minimal`, `tiktok`, `neon`, `podcast`) into the video pixels. Passing `auto_subtitles=True` on YouTube batch scheduling uploads a separate closed-caption track (requires `can_upload_captions=True` / `youtube.force-ssl`).

---

## 6. High-Retention YouTube Shorts Description, Tags & Localization

- **Lines 1–2 (Above-the-fold SEO Hook — Max 140 chars):** Two crisp, natural sentences packed with primary entity names and search keywords. **Zero links.**
- **Context & Lore (3–4 short lines):** Brief grounded background on the speaker/scene/topic for YouTube semantic search.
- **Pinned Comment Bait:** 1 engaging or friendly debate question to boost comment velocity.
- **Hashtags:** **Exactly 3 hyper-targeted hashtags** (e.g. `#patrickjane #thementalist #psychology`). **NEVER use `#shorts`** or spam tags.
- **Tags:** Up to 15 relevant search tags grounded in the video's real entities/topics.
- **Policy Disclosures:**
  - `made_for_kids`: `false` unless explicitly children's content.
  - `contains_synthetic_media`: `true` only for realistic AI-generated faces/voices/scenes; `false` for authentic footage/interviews/basic editing. Preserve channel defaults or confirm with user if unknown — never fabricate legal declarations.
  - `paid_promotion`: Preserve channel defaults or confirm with user if unknown.

---

## 7. JSON Format for External-AI `custom_clips` Submission

After calling `clipscast_transcribe_source(url=...)` and applying the rules above, submit **all clips in ONE `clipscast_create_clip_task` call** (so they appear in ONE Library folder):

```json
{
  "url": "https://www.youtube.com/watch?v=...",
  "ai_mode": "external",
  "output_format": "vertical",
  "add_subtitles": true,
  "caption_template": "hormozi",
  "custom_clips": [
    {
      "start_seconds": 2.0,
      "end_seconds": 30.0,
      "hook_title": "Why silent confidence wins every room",
      "hook_score": 23,
      "engagement_score": 21,
      "value_score": 20,
      "shareability_score": 22,
      "virality_score": 86,
      "hook_type": "statement",
      "relevance_score": 0.91,
      "reasoning": "Opens with a sharp behavioral claim and lands the payoff by 0:29.",
      "virality_reasoning": "Strong 2-second hook with high save/share appeal."
    }
  ]
}
```
