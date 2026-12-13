# Clips-Cast-YT Studio

**Clips-Cast-YT** is a self-hosted AI video clipping studio, niche analytics dashboard, MCP automation hub, and multi-channel **YouTube Batch Publishing** suite.

Paste one or multiple YouTube URLs (or upload local MP4/MOV/MKV/WEBM files), let the pipeline transcribe, select high-retention segments, frame 9:16 vertical cuts with word-synced captions, inspect genre performance and trending niche topics on **Analytics**, and batch-schedule uploads with SRT/VTT captions across one or multiple YouTube channels — directly from the Studio UI or via **OpenCode / Claude MCP**.

---

## Studio Preview

![Clips-Cast-YT Create Workbench](docs/screenshots/create-workbench.jpg)

| YouTube Publishing Center | Niche & Channel Analytics |
|---|---|
| ![YouTube Publishing Center](docs/screenshots/publishing-center.jpg) | ![Niche & Channel Analytics](docs/screenshots/niche-analytics.jpg) |

| AI Ecosystem (OpenCode & Claude MCP) | Studio Settings & Themes |
|---|---|
| ![AI Ecosystem](docs/screenshots/ai-ecosystem.png) | ![Studio Settings](docs/screenshots/studio-settings.png) |

---

## Key Capabilities

- **Multi-Channel YouTube Publishing Center (`/publishing`)**:
  - Connect multiple YouTube channels independently with encrypted AES-256-GCM OAuth tokens.
  - Batch-assign videos across specific channels, duplicate across all channels, or split evenly round-robin.
  - Dynamic region categories (`videoCategories.list`), BCP-47 video language, SEO titles/descriptions/tags, paid promotion (`false`) and synthetic media (`false`) defaults, and inline `.srt`/`.vtt` subtitles (including automatic SRT generation from clip transcripts).
  - Continuous interval scheduling (`Asia/Kolkata` default) and Daily Window scheduling with quota estimation and resumable upload worker recovery.
- **Niche & Channel Analytics (`/analytics`)**:
  - Real-time YouTube Data API & YouTube Analytics API watch-time, daily velocity curves, engagement rates, and subscriber gains.
  - **Shining Genres Breakdown** highlighting which categories yield the highest views and engagement.
  - **Trending & Shining Niche Finder** (`discover`) to filter high-engagement YouTube videos by region, category, and keyword and launch clipping in one click (`Clip Now`).
  - **Two-Way Delete Sync** detecting videos removed externally in YouTube Studio or deleting simultaneously from YouTube and Studio.
- **AI Ecosystem (`/connect`) for OpenCode & Claude**:
  - Built-in Streamable HTTP & Stdio MCP server (`mcp/`) exposing clipping, batch task orchestration (`clipscast_create_clip_tasks_batch`, `clipscast_wait_for_tasks`), trending discovery, analytics, and two-step confirmation YouTube scheduling (`preview_only=True` before final confirmation).
  - In-app setup wizard, live connectivity checks, starter prompts, and downloadable `opencode.json` / `claude_desktop_config.json` configs.
- **Studio Theme System & Workspace**:
  - Four curated Studio themes (**Lavender Mist**, **Cool Sky**, **Midnight**, **Slate Dark**) and six accent palettes (**Violet**, **Blue**, **Emerald**, **Rose**, **Amber**, **Crimson**) switchable from **Settings** (`/settings`) or the bottom-left account menu.
  - Built-in Media Vault (`/list`), clip timeline editor (`/tasks/[id]/edit`), speaker framing, word-synced captions, and local **Faster-Whisper (CTranslate2 INT8 CPU)** or cloud transcription (**AssemblyAI** / **Soniox**).
- **Hardware-Aware Queue & Thread Scheduler**:
  - Tuned FIFO admission control (`VIDEO_JOB_USER_CONCURRENCY`, `VIDEO_WORKER_MAX_JOBS`) and sequential/bounded per-video clip rendering (`CLIP_RENDER_CONCURRENCY`, `FFMPEG_ENCODE_THREADS`, `FFMPEG_FILTER_THREADS`, `FASTER_WHISPER_CPU_THREADS`) so multi-link batches never OOM-crash 4-core / 4 GB Docker environments while scaling smoothly on larger workstations.

---

## Architecture

| Component | Path | Stack |
|---|---|---|
| **Web Studio** | `frontend/` | Next.js 15 (App Router), React 19, Tailwind CSS v4, Prisma, TanStack Query |
| **API & Workers** | `backend/` | FastAPI, Python 3.11, SQLAlchemy (asyncpg), ARQ + Redis, FFmpeg, OpenCV, Faster-Whisper |
| **MCP Server** | `mcp/` | Python 3.12 FastMCP (Streamable HTTP on `:9100/mcp` + Stdio) |
| **Infrastructure** | Root | Docker Compose (`postgres`, `redis`, `backend`, `worker`, `ai-worker`, `mcp`, `frontend`) |

---

## Quick Start

### 1. Clone and configure

```bash
git clone https://github.com/Dhiman07-cyber/clip-casts-YT.git
cd clip-casts-YT
cp .env.example .env
```

Edit `.env` with:
- Transcription provider (`TRANSCRIPTION_PROVIDER=faster_whisper` for CPU-only local transcription, or `assemblyai` / `soniox` with an API key)
- One LLM provider key (`GOOGLE_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `OPENROUTER_API_KEY`, or `OLLAMA_BASE_URL`)
- Optional YouTube Publishing credentials (`YOUTUBE_GOOGLE_CLIENT_ID`, `YOUTUBE_GOOGLE_CLIENT_SECRET`, `YOUTUBE_TOKEN_ENCRYPTION_KEY`)

### 2. Launch with Docker

```bash
docker compose up -d --build
```

Open:
- **Studio UI**: [http://localhost:3107](http://localhost:3107)
- **Backend API & Docs**: [http://localhost:8000/docs](http://localhost:8000/docs)
- **MCP Endpoint**: `http://127.0.0.1:9100/mcp`

---

## Hardware & Concurrency Configuration (`.env`)

Clips-Cast-YT exposes all queue, thread, and max-clip settings cleanly via `.env`:

| Variable | 4-Core / 4GB Default | Workstation (8+ Core / 16+ GB) | Purpose |
|---|---:|---:|---|
| `VIDEO_JOB_USER_CONCURRENCY` | `2` | `4` | Concurrent video pipelines per user (extra links queue safely in Redis) |
| `VIDEO_WORKER_MAX_JOBS` | `2` | `4` | Hard ARQ worker concurrency cap |
| `CLIP_RENDER_CONCURRENCY` | `1` | `2`–`4` | Clips rendered simultaneously per active video (`1` = sequential) |
| `FFMPEG_ENCODE_THREADS` | `2` | `4` | libx264 threads per active `ffmpeg` encode |
| `FFMPEG_FILTER_THREADS` | `1` | `2` | Filtergraph & decoder threads per `ffmpeg` process |
| `FASTER_WHISPER_CPU_THREADS` | `2` | `4` | CTranslate2 threads for local CPU transcription |
| `OMP_NUM_THREADS` / `OPENCV_FOR_THREADS_NUM` | `2` | `4` | Native OpenMP / OpenCV thread cap inside workers |
| `WORKER_CPU_LIMIT` | `5.5` | *(unset)* | Docker Compose CPU cap leaving OS headroom |
| `MAX_CLIPS` | `10` | `10`–`20` | Hard cap on generated clips per task |
| `FAST_MODE_MAX_CLIPS` | `5` | `8`–`10` | Default fast-mode clip count per video |
| `MAX_VIDEO_DURATION` | `5400` | `10800` | Source video limit in seconds (hosted mode) |
| `MAX_VIDEO_UPLOAD_BYTES` | `4000000000` | `10000000000` | Max local video upload size in bytes |
| `YOUTUBE_UPLOAD_CONCURRENCY` | `2` | `3` | Concurrent scheduled YouTube upload jobs |
| `YOUTUBE_UPLOAD_DAILY_QUOTA` | `100` | `100`+ | Daily YouTube upload quota safety budget |

---

## Documentation

- [Quick Start Guide](QUICKSTART.md)
- [PC-Aware Setup Prompts (Windows & macOS)](docs/pc-setup-prompts.md)
- [Documentation Hub](docs/README.md)
- [Setup Guide](docs/setup.md)
- [Configuration & Hardware Tuning](docs/configuration.md)
- [YouTube Publishing Center Guide](docs/youtube-publishing.md)
- [Architecture Overview](docs/architecture.md)
- [API Reference](docs/api-reference.md)
- [MCP Server Guide](mcp/README.md)
- [Troubleshooting](docs/troubleshooting.md)

## License

Released under the [MIT License](LICENSE).
