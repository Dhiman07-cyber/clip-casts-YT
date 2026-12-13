# Architecture Overview — Clips-Cast-YT

```text
  Browser Studio (Next.js :3107)         OpenCode / Claude (MCP :9100/mcp)
               │                                        │
               └──────────────────┬─────────────────────┘
                                  ▼
                      FastAPI Backend (:8000)
                        ├── PostgreSQL (:5432)  — tasks, clips, YouTube accounts/batches
                        └── Redis (:6379)       — ARQ queues, FIFO slot locks, SSE progress
                                  │
                    ┌─────────────┴─────────────┐
                    ▼                           ▼
         Video & Cron Worker              AI Edit Worker
       (max_jobs = 2, cpus = 5.5)     (clip studio AI drafts)
       - YouTube download (yt-dlp)
       - Transcription (Faster-Whisper / AssemblyAI / Soniox)
       - LLM moment selection + scoring
       - Sequential FFmpeg / OpenCV 9:16 rendering
       - Scheduled resumable YouTube uploads & caption insertion
```

## Services (`docker-compose.yml`)

- **`frontend`**: Next.js 15 App Router UI hosting Create Workbench (`/`), Media Vault (`/list`), Task Detail & Editor (`/tasks/[id]`), Publishing Center (`/publishing`), Niche & Channel Analytics (`/analytics`), AI Ecosystem (`/connect`), and Studio Settings (`/settings`).
- **`backend`**: FastAPI service exposing REST endpoints, SSE job progress streams, YouTube OAuth/analytics/discovery APIs, and API key management.
- **`worker`**: ARQ video & cron worker running bounded concurrent video jobs (`VIDEO_WORKER_MAX_JOBS` / `VIDEO_JOB_USER_CONCURRENCY`), sequential/bounded FFmpeg clip renders (`CLIP_RENDER_CONCURRENCY`), scheduled YouTube uploads (`youtube_upload_concurrency`), and status sync.
- **`ai-worker`**: Lightweight ARQ worker handling interactive Studio clip edit instructions.
- **`mcp`**: FastMCP Streamable HTTP / Stdio bridge connecting OpenCode, Claude Desktop, and Claude Code directly to clipping, analytics, and confirmation-gated YouTube publishing tools.
