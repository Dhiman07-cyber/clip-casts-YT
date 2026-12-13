# Clips-Cast-YT MCP Tools & Concepts Reference

Complete reference for every tool exposed by `clipscast_mcp` and what every parameter and workflow stage means.

---

## 1. Connectivity, Presets & Discovery

### `clipscast_health()`
- **Purpose:** Verify backend + MCP connectivity, authentication status, and read runtime hardware concurrency & clip limits (`health.limits`).
- **Key returned fields:**
  - `configured`: `api_url`, `auth_mode`, `authenticated`, `download_dir`, `mcp_transport`
  - `health.limits`: `video_job_user_concurrency`, `clip_render_concurrency`, `video_worker_max_jobs`, `default_max_clips`, `fast_mode_max_clips`

### `clipscast_list_caption_templates()`
- **Purpose:** List available animated & styled caption templates (`default`, `hormozi`, `mrbeast`, `minimal`, `tiktok`, `neon`, `podcast`, plus FX templates when enabled).

### `clipscast_list_workflows()` / `clipscast_list_edit_styles()` / `clipscast_list_transitions()` / `clipscast_broll_status()`
- **Purpose:** Inspect supported clipping workflows (`highlights`, `series`, `topic`, `recap`, `trailer`), dynamic edit presets (`intensity`, `music_mood`, `grade`, `censor`), transitions, and stock B-roll availability.

---

## 2. Video Submission, Clipping & Monitoring

### `clipscast_upload_video(file_path)`
- **Purpose:** Stream a local `.mp4`, `.mov`, `.mkv`, or `.webm` file from your computer to the backend and receive an `upload://...` reference for clipping or direct YouTube scheduling. *(Requires local stdio MCP transport for local disk access.)*

### `clipscast_create_clip_task(...)`
- **Purpose:** Submit a single video URL (YouTube, Twitch, Kick, direct MP4, or `upload://...`) for transcription, AI highlight selection, 9:16 framing, and caption rendering.
- **Key parameters:**
  - `url`: Video URL or `upload://...`
  - `workflow`: `highlights` (default), `series`, `topic`, `recap`, `trailer`
  - `processing_mode`: `fast` (default), `balanced`, `quality`
  - `output_format`: `vertical` (9:16), `vertical_fit`, `vertical_pan`, `vertical_split`, `original`
  - `clip_length`: `auto`, `short` (<30s), `medium` (30–60s), `long` (60–90s)
  - `max_clips`: `1..20` (respect `health.limits`)
  - `add_subtitles`: `True` (default)
  - `caption_template`: ID from `clipscast_list_caption_templates()`
  - `youtube_category_id`, `youtube_category_name`, `youtube_language`, `youtube_channel_ids`: Optional publishing tags attached to the task

### `clipscast_create_clip_tasks_batch(tasks, ...)`
- **Purpose:** Launch 1–15 video clipping tasks in parallel with shared defaults and per-item overrides (`url`, `max_clips`, `youtube_category_id`, `youtube_category_name`, `youtube_language`, `youtube_channel_ids`).

### `clipscast_wait_for_task(task_id, timeout_seconds=90)` / `clipscast_wait_for_tasks(task_ids, timeout_seconds=90)`
- **Purpose:** Poll one or up to 15 tasks concurrently until completion or bounded timeout. Returns `completed`, `failed`, `in_progress`, and `pending_task_ids` plus every generated clip's `clip_id`, `hook_title` (the generated video title), `virality_score`, `duration`, and `text` (transcript).

### `clipscast_list_tasks(status="", limit=20)` / `clipscast_get_task(task_id)` / `clipscast_cancel_task(task_id)` / `clipscast_delete_task(task_id)`
- **Purpose:** Inspect the Media Vault (`/list`) tasks, check individual clip results, cancel running jobs, or delete tasks.

---

## 3. Clip Inspection, Editing & Local Export

### `clipscast_list_clips(task_id="", limit=50)` / `clipscast_get_clip(clip_id)`
- **Purpose:** Inspect generated clips, their transcripts, hook titles, virality scores, and download URLs.

### `clipscast_download_clip(clip_id, output_path="")` / `clipscast_export_clip(clip_id, preset="shorts")`
- **Purpose:** Download a rendered MP4 to `CLIPSCAST_DOWNLOAD_DIR` or trigger a platform-tuned export (`shorts`, `reels`, `tiktok`).

### `clipscast_edit_clip(clip_id, instruction)` / `clipscast_restyle_task(task_id, ...)` / `clipscast_trim_clip(clip_id, start_seconds, end_seconds)`
- **Purpose:** Apply AI timeline edits, restyle captions across all clips in a task, or trim start/end timestamps.

---

## 4. YouTube Channels, Categories, Trends & Analytics

### `clipscast_youtube_list_channels()`
- **Purpose:** List all connected YouTube channels (`id`, `channel_title`, `custom_url`, `status`, `can_upload_captions`, and saved channel `preferences`).

### `clipscast_youtube_list_categories(region_code="")`
- **Purpose:** Fetch official assignable YouTube categories/genres for a region (e.g. `20` Gaming, `22` People & Blogs, `24` Entertainment, `28` Science & Technology).

### `clipscast_youtube_discover_trends(category_id="", region_code="IN", query="", limit=12)`
- **Purpose:** Find trending, high-engagement YouTube videos in a niche so you can immediately pass top URLs into clipping.

### `clipscast_youtube_analytics(days=30)` / `clipscast_youtube_quota()` / `clipscast_youtube_list_ready_clips(task_id="", limit=120)`
- **Purpose:** Check view/watch-time/shining-genre performance, check remaining daily upload quota, and list completed clips ready to schedule.

---

## 5. YouTube Drafts, Multi-Channel Scheduling & Queue Management

### `clipscast_youtube_schedule_batch(items, ...)`
- **Purpose:** Stage a **draft batch** (`save_as_draft=True`, default), run a dry-run preview (`preview_only=True`), or immediately confirm & queue uploads (`save_as_draft=False`) across one or more YouTube channels.
- **Channel assignment modes:**
  - `per_item`: Specify `channel_ids` or `social_account_id` on each item to route different videos to different channels.
  - `split_evenly`: Distribute items round-robin across `channel_ids`.
  - `all_channels`: Send every item to all listed `channel_ids`.
- **Timing defaults:**
  - **1 item** without `start_at` and without `publish_now` specified → defaults to `publish_now=True` (`immediate`).
  - **2+ items** without `start_at` and without `publish_now` specified → defaults to `publish_now=False` with `interval_minutes=60` (1-hour gap).
- **Subtitles & Compliance:**
  - Set `auto_subtitles=True` to automatically generate `.srt` captions from each clip's transcript (`text`) in `subtitle_language` / `language` (BCP-47 like `en`, `en-IN`, `hi`), or supply raw `subtitle_content`.
  - YouTube uploads always enforce `paid_promotion=False` (No), `contains_synthetic_media=False` (No AI-generated/altered content), and `selfDeclaredMadeForKids=False`.

### `clipscast_youtube_list_batches(limit=20)` / `clipscast_youtube_batch_action(batch_id, action)`
- **Purpose:** List batches or `confirm` a draft batch (starting uploads), `pause`, `resume`, or `cancel` pending items.

### `clipscast_youtube_list_items(batch_id="", social_account_id="", status_group="", limit=100)`
- **Purpose:** List publication items filtered by `status_group`: `'draft'`, `'queue'`, `'scheduled'`, `'history'`, or `'failed'`.

### `clipscast_youtube_update_item(item_id, ...)`
- **Purpose:** Edit any `draft`, `paused`, or `queued` item's `title`, `description`, `tags`, `category_id`, `category_name`, `language`, `privacy_status`, `scheduled_at`, `subtitle_content`, `subtitle_language`, or `subtitle_name`.

### `clipscast_youtube_item_action(item_id, action)`
- **Purpose:** `retry` a failed item, `pause` / `resume` / `cancel` a pending item, or `delete` a draft/failed item.
