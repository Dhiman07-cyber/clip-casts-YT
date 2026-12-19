---
name: clipscast
description: Autonomous end-to-end AI video clipping, transcription, framing, viral Shorts packaging, IST peak-window scheduling, and multi-channel YouTube batch publishing skill for Clips-Cast-YT via MCP.
---

# Clips-Cast-YT (`clipscast`) Master Agent Skill

Use this skill whenever the user wants to clip YouTube/Twitch/Kick/local videos, supply custom clip timings, run external-AI vs backend-AI clipping pipelines, inspect niche trends or channel analytics, or schedule and batch-publish Shorts to YouTube via **Clips-Cast-YT**.

---

## Core Operating Rules (Read First)

1. **ONE Video = ONE Task = ONE Library Folder (CRITICAL):**
   - On the Clips-Cast-YT Library page (`/list`), each **task** is rendered as **one folder/card** containing all clips generated for that task.
   - **Never** call `clipscast_create_clip_task` multiple times or pass the same video URL multiple times to `clipscast_create_clip_tasks_batch` to get N clips!
   - If the user asks for **4 clips** or **10 clips** from 1 YouTube link: call `clipscast_create_clip_task(url=..., max_clips=4)` (or `max_clips=10`) **once**.
   - If the user gives **10 explicit timings** (e.g., `0:02–0:30`, `1:10–1:45`, ...) for 1 YouTube link: pass ALL 10 timings in `custom_clips=[...]` inside **one** `clipscast_create_clip_task` call. That downloads once, transcribes once, and puts all 10 clips inside **one single Library folder**.

2. **Two AI Modes — Always Match the User's Intent:**
   - **Mode 1: Backend AI (`ai_mode="backend"`, default)**
     - *Link only:* `clipscast_create_clip_task(url=..., max_clips=...)` — Backend downloads, transcribes, uses Gemini / the configured backend LLM to select viral moments, writes `hook_title` + `virality_score` breakdown, and renders all clips into 1 folder.
     - *Link + explicit timings:* `clipscast_create_clip_task(url=..., custom_clips=[...], ai_mode="backend")` — Backend downloads once, transcribes once, feeds **only your exact timings** (and their spoken transcript slices) to Gemini / backend LLM so it keeps those exact clips without choosing different ones while generating `hook_title`, `virality_score`, `hook_type`, `reasoning`, and subtitles.
   - **Mode 2: External AI (`ai_mode="external"` — OpenCode / Claude / OpenClaw acts as the AI; ZERO backend Gemini/LLM calls)**
     - Use whenever the user says *"you choose the clips"*, *"you write the titles/captions/scores"*, or *"don't use Gemini / external API"*:
       1. Call `clipscast_transcribe_source(url=...)` to download/reuse media and obtain the timestamped transcript (`[MM:SS - MM:SS] ...`).
       2. Read [`AI_GUIDELINES.md`](AI_GUIDELINES.md) (or call `clipscast_get_skill_docs("ai")`) so you follow the **exact same** editorial rules as Gemini (`<55` char `hook_title`, 0–25 x 4 virality rubric, sentence boundaries, caption & YouTube Shorts Master System Prompt guidelines).
       3. Select clips from the transcript (or annotate the user's supplied timings) with `hook_title`, `virality_score`, `hook_score`, `engagement_score`, `value_score`, `shareability_score`, `hook_type`, `virality_reasoning`, `relevance_score`, and `reasoning`.
       4. Call `clipscast_create_clip_task(url=..., ai_mode="external", custom_clips=[...])`. Backend reuses the cached media & transcript, makes **zero** backend LLM calls, grounds word-level subtitles, and renders all clips into **one single Library folder**.

3. **Inspect Hardware & `.env` Limits First:**
   - Call `clipscast_health` before launching jobs. Read `health.limits` (`video_job_user_concurrency`, `clip_render_concurrency`, `video_worker_max_jobs`, `default_max_clips`, `fast_mode_max_clips`) and never exceed those bounds.

4. **Never Guess Channels or Categories:**
   - Always call `clipscast_youtube_list_channels` and `clipscast_youtube_list_categories`. If the user did not specify target channels or category/niche, present connected channels and ask before scheduling.

5. **Draft by Default — Never Publish Without Permission:**
   - Stage batches with `clipscast_youtube_prepare_schedule` or `clipscast_youtube_schedule_batch(..., save_as_draft=True)` unless the user explicitly commanded immediate upload *and* named target channel(s). Wait for explicit approval before calling `clipscast_youtube_batch_action(batch_id, "confirm")`.

6. **YouTube Upload Scheduling Windows (`Asia/Kolkata` / IST) & Runway Rule:**
   - Follow [`UPLOAD_SCHEDULING_GUIDELINES.md`](UPLOAD_SCHEDULING_GUIDELINES.md) (`clipscast_get_skill_docs("scheduling")`) whenever scheduling Shorts without explicit user-fixed timestamps:
     - **Strongest Overlap Peak:** **7:30 PM – 9:30 PM IST** (within prime **7:00 PM – 10:30 PM IST**).
     - **Midday Window:** **12:00 PM – 2:30 PM IST**.
     - **Overnight Tier-1 Window:** **11:00 PM – 3:30 AM IST**.
     - **Runway Rule:** NEVER schedule near the closing edge of a window (e.g., never publish at 9:00 PM when the peak overlap ends at 9:30 PM — only 30 min left). Always leave **60–90+ minutes of active window runway** (anchor prime uploads at **7:00 PM – 8:15 PM IST**, ideally **7:30 PM IST**; midday at **12:00 PM – 1:30 PM IST**; overnight at **11:00 PM – 1:30 AM IST**).

7. **Metadata, Subtitles & Compliance:**
   - Follow [`AI_GUIDELINES.md`](AI_GUIDELINES.md) for `<55` char viral Shorts titles, 140-char SEO hooks (zero links), 3 hyper-targeted hashtags (never `#shorts`), clean `.srt`/`.vtt` captions (`auto_subtitles=True` when requested), and honest policy disclosures (`made_for_kids=False` unless kids' content; preserve saved channel defaults for `paid_promotion` and `contains_synthetic_media`, and highlight unanswered disclosures for user confirmation rather than fabricating).

---

## Companion Guides (Read via `clipscast_get_skill_docs` or MCP Resources)

- [`AI_GUIDELINES.md`](AI_GUIDELINES.md) (`clipscast://skills/AI_GUIDELINES.md`) — Exact clip selection, `hook_title`, virality scoring, subtitle/caption, and YouTube Shorts Master System Prompt guidelines.
- [`UPLOAD_SCHEDULING_GUIDELINES.md`](UPLOAD_SCHEDULING_GUIDELINES.md) (`clipscast://skills/UPLOAD_SCHEDULING_GUIDELINES.md`) — IST upload windows (India + Tier-1 + Tier-2), peak overlap priority, and runway protection rules.
- [`SETUP_AND_ENV.md`](SETUP_AND_ENV.md) (`clipscast://skills/SETUP_AND_ENV.md`) — Global MCP client configs (OpenCode, Claude Code, Claude Desktop, OpenClaw) and `.env` reference.
- [`MCP_TOOLS_REFERENCE.md`](MCP_TOOLS_REFERENCE.md) (`clipscast://skills/MCP_TOOLS_REFERENCE.md`) — Complete parameter and return-value reference for all MCP tools.

---

## End-to-End Workflows

### Workflow 1: Single Video (Link or Local File)
- **Local file (`.mp4`, `.mov`, `.mkv`, `.webm`):** Call `clipscast_upload_video(file_path)` first to get `upload://...`.
- **Automatic backend AI:** `clipscast_create_clip_task(url=..., max_clips=N, workflow=..., processing_mode=..., output_format=..., add_subtitles=True, caption_template=...)` -> poll with `clipscast_wait_for_task`.
- **Explicit timings + backend AI enrichment:** `clipscast_create_clip_task(url=..., custom_clips=[{"start_seconds": ..., "end_seconds": ...}, ...], ai_mode="backend")` -> poll with `clipscast_wait_for_task`.
- **External AI (OpenCode / Claude):** `clipscast_transcribe_source(url=...)` -> analyze transcript & score clips per `AI_GUIDELINES.md` -> `clipscast_create_clip_task(url=..., ai_mode="external", custom_clips=[...])` -> poll with `clipscast_wait_for_task`.

### Workflow 2: Multiple Distinct Videos (2–15 Different Links)
- Only use `clipscast_create_clip_tasks_batch` for **different** source videos (bounded by `health.limits.video_job_user_concurrency`).
- Monitor all tasks with `clipscast_wait_for_tasks(task_ids=..., timeout_seconds=90)`, re-calling with `pending_task_ids` until `all_finished` is `true`.

### Workflow 3: Trend Discovery
- Call `clipscast_youtube_discover_trends(category_id=..., region_code=..., query=..., limit=...)` to surface high-engagement niche videos before clipping.

### Workflow 4: Draft, Edit & Publish to YouTube
1. Call `clipscast_youtube_list_channels()`, `clipscast_youtube_list_categories()`, and `clipscast_youtube_quota()`.
2. Generate Shorts SEO metadata (`AI_GUIDELINES.md`) and IST runway-safe slots (`UPLOAD_SCHEDULING_GUIDELINES.md`).
3. Stage draft with `clipscast_youtube_prepare_schedule(...)` or `clipscast_youtube_schedule_batch(..., save_as_draft=True)`.
4. Present full draft summary (channels, titles, descriptions, tags, categories, subtitles, compliance flags, IST publish slots) and **wait** for user approval.
5. Tweak any field via `clipscast_youtube_update_item(...)` if asked, then call `clipscast_youtube_batch_action(batch_id, "confirm")` once approved.
6. Optionally export/download local MP4s with `clipscast_download_clip` / `clipscast_export_clip`.
