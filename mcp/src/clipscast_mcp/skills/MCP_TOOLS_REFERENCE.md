# Clips-Cast-YT MCP Tools & Concepts Reference

Complete reference for every tool, resource, and prompt exposed by `clipscast_mcp`.

---

## 1. Connectivity, Skill Docs, Presets & Discovery

### `clipscast_health()`
- **Purpose:** Verify backend + MCP connectivity, authentication status, and read runtime hardware concurrency & clip limits (`health.limits`).

### `clipscast_get_skill_docs(doc="all")`
- **Purpose:** Read the complete Clips-Cast-YT application skills and guidelines directly from the MCP server (`"all"`, `"skill"`, `"ai"`, `"scheduling"`, `"setup"`, `"tools"`).
- Also exposed as MCP Resources: `clipscast://skills/SKILL.md`, `clipscast://skills/AI_GUIDELINES.md`, `clipscast://skills/UPLOAD_SCHEDULING_GUIDELINES.md`, `clipscast://skills/SETUP_AND_ENV.md`, `clipscast://skills/MCP_TOOLS_REFERENCE.md`.

### `clipscast_system_status()` / `clipscast_preflight_source(url)`
- **Purpose:** Inspect setup readiness, CPU/RAM/disk resources, storage usage, and video metadata/duration/warnings before queuing.

### `clipscast_list_caption_templates()` / `clipscast_list_workflows()` / `clipscast_list_edit_styles()` / `clipscast_list_transitions()` / `clipscast_broll_status()`
- **Purpose:** Inspect caption templates (`default`, `hormozi`, `mrbeast`, `minimal`, `tiktok`, `neon`, `podcast`, plus FX templates when enabled), workflows, dynamic edit presets, transitions, and B-roll status.

---

## 2. Transcription, Single-Folder Clipping & AI Modes

### `clipscast_transcribe_source(url, processing_mode="fast", timeout_seconds=300)`
- **Purpose:** Download/reuse source media and generate its full timestamped transcript (`[MM:SS - MM:SS] ...`) **without calling Gemini/backend LLM**.
- Ideal for **External AI Mode (`ai_mode="external"`)**: inspect the transcript in OpenCode/Claude, select clips or write `hook_title` / `virality_score` / `reasoning` for user timings per `AI_GUIDELINES.md`, then pass them into `clipscast_create_clip_task(url=..., ai_mode="external", custom_clips=[...])`. The subsequent render task reuses the cached transcript & media automatically.

### `clipscast_upload_video(file_path)`
- **Purpose:** Stream a local `.mp4`, `.mov`, `.mkv`, or `.webm` file to the backend and receive an `upload://...` reference *(requires local stdio transport)*.

### `clipscast_create_clip_task(...)`
- **Purpose:** Create **one** task (= **one folder** on the Library page `/list`) containing all clips for a single video.
- **Key parameters:**
  - `url`: YouTube, Twitch, Kick, direct MP4, or `upload://...`.
  - `max_clips`: `1..20` for automatic highlight count in ONE task (never create N tasks for N clips!).
  - `custom_clips`: List of `1..20` explicit clip timing objects inside **one task** so all N clips stay in **one Library folder**. Each object accepts:
    - `start_seconds` / `end_seconds` (number of seconds or `"MM:SS"` / `"HH:MM:SS"` string)
    - Optional `hook_title` (or `title`, `<55` chars), `virality_score` (0–100), `hook_score` (0–25), `engagement_score` (0–25), `value_score` (0–25), `shareability_score` (0–25), `hook_type`, `virality_reasoning`, `relevance_score` (0.0–1.0), `reasoning`, `text`.
  - `ai_mode`:
    - `"backend"` (default): Gemini / backend LLM picks moments (when `custom_clips` omitted) OR enriches **only** the supplied `custom_clips` timings with `hook_title`, `virality_score`, and `reasoning` without altering timings.
    - `"external"`: Zero backend Gemini/LLM calls — uses OpenCode/Claude-supplied `custom_clips` selections, `hook_title`, and scores directly while still running word-level subtitle burning and 9:16 framing.
  - `workflow`: `highlights` (default), `series`, `topic`, `recap`, `trailer`.
  - `processing_mode`: `fast` (default), `balanced`, `quality`.
  - `output_format`: `vertical` (9:16), `vertical_fit`, `vertical_pan`, `vertical_split`, `original`.
  - `clip_length`: `auto`, `short`, `medium`, `long`.
  - `add_subtitles`: `True` (default), `caption_template`: ID from `clipscast_list_caption_templates()`.
  - `youtube_category_id`, `youtube_category_name`, `youtube_language`, `youtube_channel_ids`: Optional publishing metadata.

### `clipscast_create_clip_tasks_batch(tasks, ...)`
- **Purpose:** Launch 1–15 **distinct** videos in parallel. Rejects duplicate entries for the same canonical video URL unless they target distinct workflows or `start_seconds`/`end_seconds` ranges (preventing accidental multi-folder spam).

### `clipscast_wait_for_task(task_id, ...)` / `clipscast_wait_for_tasks(task_ids, ...)`
- **Purpose:** Poll single or multiple tasks concurrently until completion and retrieve every clip's `clip_id`, `hook_title`, `virality_score`, `duration`, and `text`.

### `clipscast_list_tasks(...)` / `clipscast_get_task(task_id)` / `clipscast_pause_task(task_id)` / `clipscast_resume_task(task_id)` / `clipscast_retry_failed_clips(task_id)` / `clipscast_cancel_task(task_id)` / `clipscast_delete_task(task_id)`
- **Purpose:** Inspect and manage tasks in the Media Vault (`/list`).

---

## 3. Clip Inspection, Editing & Local Export

- `clipscast_list_clips(task_id)` — List generated clips in a task.
- `clipscast_download_clip(task_id, clip_id, filename="")` — Download rendered MP4 to `CLIPSCAST_DOWNLOAD_DIR`.
- `clipscast_export_clip(task_id, clip_id, preset="shorts"|"reels"|"tiktok", filename="")` — Re-encode & save platform export locally.

---

## 4. YouTube Channels, Categories, Trends & Analytics

- `clipscast_youtube_list_channels()` — Connected channels, defaults, and `can_upload_captions`.
- `clipscast_youtube_list_categories(region_code="")` — Assignable YouTube categories (`20` Gaming, `22` People & Blogs, `24` Entertainment, `28` Science & Tech, etc.).
- `clipscast_youtube_discover_trends(category_id="", region_code="IN", query="", limit=12)` — Find viral niche candidates.
- `clipscast_youtube_analytics(days=30)` / `clipscast_youtube_quota()` / `clipscast_youtube_list_ready_clips(task_id="", limit=120)`.

---

## 5. YouTube Drafts, Multi-Channel Scheduling & Queue Management

- `clipscast_youtube_prepare_schedule(items, ...)` — Stage 1 safe draft creation (`confirm=False`). Respects `UPLOAD_SCHEDULING_GUIDELINES.md` IST windows (`19:30` strongest overlap, `12:00–13:30`, `23:00–01:30`) when explicit timestamps or `daily_window` bounds are provided.
- `clipscast_youtube_schedule_batch(items, ...)` — Stage draft (`save_as_draft=True`), dry-run (`preview_only=True`), or direct queue (`save_as_draft=False`) across `per_item`, `split_evenly`, or `all_channels`.
- `clipscast_youtube_list_batches(limit=20)` / `clipscast_youtube_batch_action(batch_id, "confirm"|"pause"|"resume"|"cancel")`.
- `clipscast_youtube_list_items(...)` / `clipscast_youtube_update_item(...)` / `clipscast_youtube_item_action(item_id, "retry"|"pause"|"resume"|"cancel"|"delete")`.
- `clipscast_youtube_upload_caption(item_id, subtitle_content, language="en", name="Subtitles")` / `clipscast_youtube_list_captions(item_id)`.
