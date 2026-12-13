---
name: clipscast
description: Autonomous end-to-end AI video clipping, transcription, framing, and multi-channel YouTube batch publishing skill for Clips-Cast-YT via MCP.
---

# Clips-Cast-YT AI Agent Skill

Use this skill whenever the user wants to clip YouTube/stream/local videos, edit or export short-form clips, inspect niche analytics or trending videos, or draft and batch-publish videos to YouTube channels via **Clips-Cast-YT (`clipscast`)**.

---

## Core Operating Rules

1. **Inspect hardware & `.env` limits first:** Always call `clipscast_health` before launching clipping jobs. Read `health.limits` (`video_job_user_concurrency`, `clip_render_concurrency`, `video_worker_max_jobs`, `default_max_clips`, `fast_mode_max_clips`) and never exceed those bounds.
2. **Never guess destination YouTube channels or niches:** Always call `clipscast_youtube_list_channels` and `clipscast_youtube_list_categories`. If the user did not specify which channel or category/niche to use, present their connected channels and ask before scheduling.
3. **Draft by default — never publish without permission:** Always create YouTube batches with `save_as_draft=True` (default) unless the user explicitly commanded immediate upload/publish *and* already provided the target channel(s). Wait for explicit user confirmation (`"yes, upload it"`, `"go ahead"`, etc.) before calling `clipscast_youtube_batch_action(batch_id, "confirm")`.
4. **Always use Clips-Cast-YT titles & transcript subtitles:**
   - **Title:** Use each clip's Clips-Cast-YT generated `hook_title` as the YouTube `title` (unless the user provides a custom title).
   - **Description & Tags:** Write a concise, accurate SEO description and relevant tags.
   - **Subtitles / Captions:** Enable `auto_subtitles=True` so the clip's transcript (`text`) is converted into `.srt` subtitles in the matching BCP-47 language (e.g., `en-IN`, `en`, `hi`), or pass custom `.srt`/`.vtt` via `subtitle_content`.
   - **Compliance Defaults:** Paid promotion = **No** (`false`), AI-generated / synthetic content = **No** (`contains_synthetic_media: false`), Made for kids = **No** (`selfDeclaredMadeForKids: false`).
5. **Default scheduling timing when the user does not specify exact times:**
   - **1 video** without a time: schedule **instantly** (`publish_now=True` when confirmed).
   - **2 or more videos (batch)** without a time: schedule with a **1-hour gap** (`publish_now=False`, `interval_minutes=60`).

---

## Phase 1: Video Submission, Transcription & Clipping

### Case A: 1 Video Link or Local File
- For a local file on the user's computer (`.mp4`, `.mov`, `.mkv`, `.webm`), upload it first with `clipscast_upload_video(file_path)` (requires local stdio MCP transport) to obtain an `upload://...` URL.
- Launch clipping with `clipscast_create_clip_task(url=..., max_clips=..., workflow=..., processing_mode=..., output_format=..., add_subtitles=True, caption_template=...)`.
- Respect `health.limits.default_max_clips` / `fast_mode_max_clips` if the user did not specify `max_clips`.

### Case B: 2 or More Videos (Parallel Sub-Agents / Batch)
- Launch **parallel sub-agents** (one sub-agent per video, bounded by `health.limits.video_job_user_concurrency` / `video_worker_max_jobs`) OR submit them together via `clipscast_create_clip_tasks_batch(tasks=[...])`.
- Tag each video with `youtube_category_id`, `youtube_category_name`, and `youtube_language` when known.
- Monitor progress with `clipscast_wait_for_tasks(task_ids=..., timeout_seconds=90)`. If `all_finished` is `false`, re-call `clipscast_wait_for_tasks` with `pending_task_ids` until all tasks reach `"completed"` or `"error"`.
- Every sub-agent must return its completed `clip_id`s, `hook_title`s, `virality_score`s, `duration`s, and `text` transcripts back to the main orchestrator agent.

### Case C: Trend Discovery (When User Asks to Find Viral Topics)
- Call `clipscast_youtube_discover_trends(category_id=..., region_code=..., query=..., limit=...)` to find high-engagement YouTube videos in a niche, show the top candidates or proceed as requested into Phase 1 clipping.

---

## Phase 2: YouTube Channel Routing, Draft Review, Editing & Publishing

1. **Fetch Channels & Categories:**
   - Call `clipscast_youtube_list_channels()` to see connected channels (`id`, `channel_title`, `preferences.default_category_id`, `preferences.default_language`, `can_upload_captions`).
   - Call `clipscast_youtube_list_categories(region_code=...)` to get valid YouTube category IDs (e.g., `20` Gaming, `22` People & Blogs, `24` Entertainment, `28` Science & Technology).
   - Call `clipscast_youtube_quota()` to verify remaining daily upload slots.

2. **Route & Stage as Draft (`save_as_draft=True`):**
   - Route videos by channel/niche (`channel_ids` per item, `assignment_mode="per_item"`, `assignment_mode="split_evenly"`, or `assignment_mode="all_channels"`).
   - Call `clipscast_youtube_schedule_batch(..., save_as_draft=True)` so a real draft batch is saved in the **YouTube Publishing Center** (`/publishing` → **Drafts & Queue → Drafts**).
   - Present the complete draft summary to the user:
     - Batch ID and target channel(s)
     - Each clip's title (from Clips-Cast-YT `hook_title`), category, language, subtitle track, and scheduled slot (or Immediate for 1 video)
     - Compliance flags (Paid promotion: No, Synthetic/AI media: No, Made for kids: No)

3. **Edit Drafts Anytime (Before Confirmation):**
   - If the user asks to tweak titles, descriptions, tags, category, language, schedule timestamps, visibility (`private`/`unlisted`/`public`), or `.srt`/`.vtt` subtitles, call `clipscast_youtube_update_item(item_id=..., ...)`.
   - Users can also inspect and edit every drafted field directly in the Studio UI at `/publishing` (**Drafts & Queue → Drafts → Edit**).

4. **Confirm & Publish (Only After User Approval, or Explicit Direct Upload Request):**
   - After the user confirms, call `clipscast_youtube_batch_action(batch_id=..., action="confirm")`.
   - Monitor progress with `clipscast_youtube_list_items(batch_id=...)` and retry/pause/resume/cancel via `clipscast_youtube_item_action` or `clipscast_youtube_batch_action`.

5. **Local Download / Platform Export (Optional):**
   - If the user wants finished MP4 files saved on their machine instead of (or in addition to) YouTube publishing, call `clipscast_download_clip(clip_id=...)` or `clipscast_export_clip(clip_id=..., preset="shorts"|"reels"|"tiktok")`.
