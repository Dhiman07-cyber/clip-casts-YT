# Clips-Cast-YT

**Clips-Cast-YT** is a self-hosted AI video clipping studio, multi-channel YouTube Analytics dashboard, MCP automation hub, and batch YouTube Shorts publishing suite — built for creators and operators who want complete control over their pipeline, media, and channels.

Drop in a YouTube, Twitch, or Kick link (or upload local MP4/MOV/MKV/WEBM files), let the pipeline transcribe, select high-retention moments, reframe into 9:16 vertical cuts (including **Dynamic Framing** and **Podcast Dynamic** speaker + reaction split-screen), render word-synced captions, inspect live **Channel Analytics** & **Discover Videos**, and batch-schedule uploads across multiple YouTube channels — from the Studio UI or autonomously via **OpenCode / Claude MCP**.

---

## Studio Walkthrough

### Create Workbench
Paste a video URL or upload local media, pick **Smart Pace** / **Quick Hook (15–30s)** / **Standard Cut (30–60s)** / **Deep Cut (1–2 min)**, drag the **1–15 Clips** slider, choose **Dynamic Framing**, **Podcast Dynamic**, **Movie & Dialogue**, **Dual Split**, or **Full Canvas**, select from 7 caption styles with live preview, and tag output YouTube Category & Language up front.

![Clips-Cast-YT Create Workbench](docs/screenshots/create-workbench.jpg)

### Media Vault (Library)
Every video generation is grouped into one clean folder with instant search, status filtering, hover previews, batch selection/deletion with toast notifications, and a built-in timeline editor.

![Clips-Cast-YT Library](docs/screenshots/library.png)

### YouTube Publishing Center
Connect multiple YouTube channels independently with AES-256-GCM encrypted OAuth tokens, pick unscheduled clip folders, customize titles, descriptions, categories, languages, disclosures, and `.srt` subtitles, and batch-schedule uploads across channels.

![YouTube Publishing Center](docs/screenshots/publishing-center.jpg)

### Channel Analytics
Switch between connected channels from a single selector to inspect channel-specific KPIs, daily trend charts, **Average Retention Trend**, **Engaged vs. Swipe-Away Rate**, **Reach & Traffic Sources**, **Devices & Screens**, **Audience Demographics**, **Top Geographies** (full country names), and **Published Videos & Retention**.

![Channel Analytics](docs/screenshots/channel-analytics.jpg)

### Discover Videos
Browse trending YouTube videos by country, category, or keyword and send any video straight into the clipping pipeline in one click.

![Discover Videos](docs/screenshots/discover-videos.jpg)

### AI Ecosystem (OpenCode, Claude Code & Claude Desktop)
Built-in Streamable HTTP (`:9100/mcp`) & Stdio MCP server with one-click config generation, copy-paste AI setup prompts, downloadable 5-guide Skill Pack (`SKILL.md`, `AI_GUIDELINES.md`, `UPLOAD_SCHEDULING_GUIDELINES.md`, `SETUP_AND_ENV.md`, `MCP_TOOLS_REFERENCE.md`), and scoped API keys.

![AI Ecosystem](docs/screenshots/ai-ecosystem.jpg)

### Studio Settings & Themes
Switch between **Lavender Mist**, **Cool Sky**, **Midnight**, and **Slate Dark** themes with 6 accent colors (**Violet**, **Blue**, **Emerald**, **Rose**, **Amber**, **Crimson**) persisted before first paint, plus transcription, rendering, and YouTube defaults.

![Studio Settings](docs/screenshots/settings.jpg)

---

## Architecture

| Component | Path | Stack |
|---|---|---|
| **Web Studio** | `frontend/` | Next.js 15 (App Router), React 19, Tailwind CSS v4, Prisma, TanStack Query, Sonner |
| **API & Workers** | `backend/` | FastAPI, Python 3.11, SQLAlchemy (`asyncpg`), ARQ + Redis, FFmpeg, OpenCV, Faster-Whisper |
| **MCP Server** | `mcp/` | Python 3.12 FastMCP (Streamable HTTP on `:9100/mcp` + Stdio) |
| **Infrastructure** | Root | Docker Compose (`postgres`, `redis`, `backend`, `worker`, `ai-worker`, `mcp`, `frontend`) |

---

## Quick Start

### Option A: One-Prompt AI Auto-Setup (Recommended for Fresh Forks)
Fork or clone this repository, open it in your AI coding assistant (**Antigravity**, **OpenCode**, **Claude Code**, or **Cursor**), and paste this prompt:

```text
Set up Clips-Cast-YT in this workspace from scratch:
1. Copy .env.example to .env if .env does not exist.
2. Generate secure random 32+ character values for BETTER_AUTH_SECRET, BACKEND_AUTH_SECRET, APP_SETTINGS_ENCRYPTION_KEY, and YOUTUBE_TOKEN_ENCRYPTION_KEY (Fernet base64 key) in .env.
3. Keep POSTGRES_DB=clipscast, POSTGRES_USER=clipscast, and POSTGRES_PASSWORD=clipscast_password in .env so they match docker-compose.yml (do NOT run manual `prisma db push` or `prisma migrate deploy` against the Docker database — the backend initializes and migrates PostgreSQL idempotently on startup).
4. Ask me for my LLM API key (GOOGLE_API_KEY / OPENAI_API_KEY / ANTHROPIC_API_KEY / OPENROUTER_API_KEY) and optional YouTube OAuth client credentials if not already set.
5. Run `docker compose up -d --build` and verify all containers are healthy, then confirm http://localhost:3107 (Studio), http://localhost:8000/docs (API), and http://127.0.0.1:9100/mcp (MCP) are reachable.
```

### Option B: Manual Setup

1. **Clone and configure `.env`**

   ```bash
   git clone https://github.com/Dhiman07-cyber/clip-casts-YT.git
   cd clip-casts-YT
   cp .env.example .env
   ```

   Edit `.env` and set:
   - Random secrets for `BETTER_AUTH_SECRET`, `BACKEND_AUTH_SECRET`, and `APP_SETTINGS_ENCRYPTION_KEY`
   - Transcription provider (`TRANSCRIPTION_PROVIDER=faster_whisper` for local CPU transcription, or `assemblyai` / `soniox`)
   - One LLM provider (`GOOGLE_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `OPENROUTER_API_KEY`, or `OLLAMA_BASE_URL`)
   - Optional YouTube Publishing & Analytics OAuth (`YOUTUBE_GOOGLE_CLIENT_ID`, `YOUTUBE_GOOGLE_CLIENT_SECRET`, `YOUTUBE_TOKEN_ENCRYPTION_KEY`) — make sure **YouTube Data API v3** and **YouTube Analytics API** are both enabled in your Google Cloud Console project

2. **Launch with Docker Compose**

   ```bash
   docker compose up -d --build
   ```

   > **Note on Database Setup:** PostgreSQL is initialized and migrated idempotently by `backend` (`init_db()` + `backend/src/migrations/sql/*.sql`) on startup using `POSTGRES_USER=clipscast` and `POSTGRES_DB=clipscast` from `docker-compose.yml`. Do **not** run `prisma db push` or `prisma migrate deploy` manually against the Docker database.

3. **Open the Studio**
   - **Studio UI**: [http://localhost:3107](http://localhost:3107)
   - **Backend API & Docs**: [http://localhost:8000/docs](http://localhost:8000/docs)
   - **MCP Endpoint**: `http://127.0.0.1:9100/mcp`

---

## Hardware & Concurrency Configuration (`.env`)

| Variable | 4-Core / 4GB Default | Workstation (8+ Core / 16+ GB) | Purpose |
|---|---:|---:|---|
| `VIDEO_JOB_USER_CONCURRENCY` | `2` | `4` | Concurrent video pipelines per user |
| `VIDEO_WORKER_MAX_JOBS` | `2` | `4` | Hard ARQ worker concurrency cap |
| `CLIP_RENDER_CONCURRENCY` | `1` | `2`–`4` | Clips rendered simultaneously per active video |
| `FFMPEG_ENCODE_THREADS` | `2` | `4` | `libx264` threads per active `ffmpeg` encode |
| `FFMPEG_FILTER_THREADS` | `1` | `2` | Filtergraph & decoder threads per `ffmpeg` process |
| `FASTER_WHISPER_CPU_THREADS` | `2` | `4` | CTranslate2 threads for local CPU transcription |
| `MAX_CLIPS` | `15` | `15`–`20` | Hard cap on generated clips per task |
| `YOUTUBE_UPLOAD_CONCURRENCY` | `2` | `3` | Concurrent scheduled YouTube upload jobs |
| `YOUTUBE_UPLOAD_DAILY_QUOTA` | `100` | `100`+ | Daily YouTube upload quota safety budget |

---

## Verification & Development Commands

- **Frontend Typecheck**: `cd frontend && pnpm exec tsc --noEmit --incremental false`
- **Frontend Unit Tests**: `cd frontend && pnpm run test`
- **Changelog Check**: `cd frontend && pnpm exec vitest run src/lib/changelog.test.ts`
- **MCP Tests**: `cd mcp && uv run --with pytest pytest tests -q`

---

## Documentation

- [AI Agent Master Skill](SKILL.md)
- [MCP Server Guide](mcp/README.md)
- [Caption Generation Guidelines](docs/optional/CAPTION_GENERATION_GUIDELINES.md)
- [Changelog](CHANGELOG.md)

## License

Released under the [MIT License](LICENSE).
