# Clips-Cast-YT MCP Server

A [Model Context Protocol](https://modelcontextprotocol.io) (MCP) server for **Clips-Cast-YT** — turn long-form YouTube videos or local uploads into vertical, word-captioned short clips, explore trending niche videos and channel analytics, and batch-schedule uploads to multiple YouTube channels from **OpenCode**, **Claude Desktop**, **Claude Code**, or **Cursor**.

By default inside Docker Compose, the MCP server listens on **`http://127.0.0.1:9100/mcp`** (Streamable HTTP) and connects directly to the internal backend at `CLIPSCAST_API_URL=http://backend:8000`.

## Available Tools

| Tool | Purpose |
|---|---|
| `clipscast_health` | Check backend API + MCP connectivity and configuration |
| `clipscast_get_skill_docs` | Read Clips-Cast-YT skills (`SKILL.md`), AI guidelines (`AI_GUIDELINES.md`), and IST upload scheduling windows (`UPLOAD_SCHEDULING_GUIDELINES.md`) directly from MCP |
| `clipscast_transcribe_source` | Download/reuse media and return timestamped transcript without running Gemini (for `ai_mode='external'`) |
| `clipscast_list_caption_templates` | List available subtitle & dynamic caption styles |
| `clipscast_list_workflows` / `clipscast_list_edit_styles` | Inspect supported workflows and edit effects |
| `clipscast_create_clip_task` | Start clipping a single YouTube/video URL into ONE Library folder (supports `max_clips`, `custom_clips` multi-timing list, and `ai_mode='backend'\|'external'`) |
| `clipscast_create_clip_tasks_batch` | Launch 1–15 distinct clipping tasks safely in one batch (rejects accidental duplicate URLs for 1 video) |
| `clipscast_wait_for_task` / `clipscast_wait_for_tasks` | Wait concurrently for one or multiple clipping jobs to complete |
| `clipscast_upload_video` | Upload a local `.mp4`/`.mov`/`.mkv`/`.webm` file (`upload://...`) |
| `clipscast_youtube_list_channels` | List connected YouTube channels, languages, categories, and caption permissions |
| `clipscast_youtube_list_categories` | Fetch dynamic region YouTube categories (`videoCategories.list`) |
| `clipscast_youtube_list_ready_clips` | List completed clips ready for publishing |
| `clipscast_youtube_quota` | Check daily YouTube upload quota usage |
| `clipscast_youtube_schedule_batch` | Preview (`preview_only=True`) or commit (`preview_only=False`) multi-channel YouTube batch uploads with SEO titles, descriptions, tags, BCP-47 language, compliance flags, and `.srt`/auto-transcript captions |
| `clipscast_youtube_list_batches` / `clipscast_youtube_batch_action` | Inspect, confirm, pause, resume, or cancel scheduled batches |
| `clipscast_youtube_list_items` / `clipscast_youtube_update_item` / `clipscast_youtube_item_action` | Edit item metadata/subtitles, retry, pause, resume, cancel, or delete |
| `clipscast_youtube_analytics` | Fetch uploaded video views/likes/comments, YouTube Analytics watch time, and Shining Genre rankings |
| `clipscast_youtube_discover_trends` | Discover high-engagement trending YouTube videos by region, category, or keyword |
| `clipscast_download_clip` / `clipscast_export_clip` | Save rendered MP4s or platform exports locally |

## Quick Setup (OpenCode & Claude)

Generate or copy your ready-to-use `opencode.json` and `claude_desktop_config.json` directly inside the Studio UI at **[http://localhost:3107/connect](http://localhost:3107/connect)** (**AI Ecosystem**), or use:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "clip-casts-yt": {
      "type": "remote",
      "url": "http://127.0.0.1:9100/mcp",
      "enabled": true,
      "headers": {
        "Authorization": "Bearer YOUR_API_KEY"
      }
    }
  }
}
```

> **Two-step confirmation flow:** Ask OpenCode to preview batches with `preview_only=True` so you can verify every clip title, SEO description, category, language, subtitle track, and publish timestamp before confirming the final upload.

## Tests

```bash
cd mcp && uv run --with pytest pytest tests -q
```
