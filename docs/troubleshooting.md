# Troubleshooting — Clips-Cast-YT

## Multi-video jobs overwhelm CPU or crash Docker

- Check your `.env` concurrency limits (recommended 4-core / 4 GB Docker defaults):
  ```env
  VIDEO_JOB_USER_CONCURRENCY=2
  VIDEO_WORKER_MAX_JOBS=2
  CLIP_RENDER_CONCURRENCY=1
  FFMPEG_ENCODE_THREADS=2
  FFMPEG_FILTER_THREADS=1
  FASTER_WHISPER_CPU_THREADS=2
  WORKER_CPU_LIMIT=5.5
  ```
- Apply updated container environment & limits without wiping your database:
  ```bash
  docker compose up -d worker backend
  ```

## `YouTube Analytics API` shows empty daily watch-time

1. Enable **YouTube Analytics API** alongside **YouTube Data API v3** in Google Cloud Console.
2. Disconnect and reconnect your channel in **Publishing Center (`/publishing`)** so the updated `yt-analytics.readonly` OAuth scope is granted.

## MCP connection from OpenCode or Claude returns `401` or fails

- Ensure `clipscast-mcp` is healthy (`docker compose ps mcp`).
- Self-hosted default allows localhost MCP connections on `http://127.0.0.1:9100/mcp` using `CLIPSCAST_USER_ID=local-user`.
- If you enabled bearer enforcement (`CLIPSCAST_MCP_REQUIRE_BEARER_AUTH=true`), generate an API key in **AI Ecosystem (`/connect`)** and update your `Authorization: Bearer sk_...` header in `opencode.json` / `claude_desktop_config.json`.
