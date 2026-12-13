# Clips-Cast-YT Quick Start Guide

Run **Clips-Cast-YT Studio** with Docker in minutes. Local self-hosted installs open directly into the Studio workbench at [http://localhost:3107](http://localhost:3107) with the **Create Workbench**, **Media Vault** (`/list`), **Publishing Center** (`/publishing`), **Niche Analytics** (`/analytics`), and **AI Ecosystem** (`/connect`) ready out of the box.

## Prerequisites

1. **Docker Desktop** (or Docker Engine + Compose v2) running
2. **Transcription** (`faster_whisper` locally with no key, or AssemblyAI / Soniox API key)
3. **One LLM Provider Key**:
   - Gemini (`GOOGLE_API_KEY`)
   - OpenRouter (`OPENROUTER_API_KEY`)
   - OpenAI (`OPENAI_API_KEY`)
   - Anthropic (`ANTHROPIC_API_KEY`)
   - Local Ollama (`LLM=ollama:<model>`, `OLLAMA_BASE_URL`)

## 1. Create `.env`

```bash
cp .env.example .env
```

Minimal configuration example inside `.env`:

```env
TRANSCRIPTION_PROVIDER=faster_whisper
FASTER_WHISPER_MODEL=base
FASTER_WHISPER_COMPUTE_TYPE=int8
FASTER_WHISPER_CPU_THREADS=2

LLM=google-gla:gemini-2.5-flash
GOOGLE_API_KEY=your_google_api_key

# Safe multi-video concurrency defaults (4-core / 4GB Docker host)
VIDEO_JOB_USER_CONCURRENCY=2
VIDEO_WORKER_MAX_JOBS=2
CLIP_RENDER_CONCURRENCY=1
FFMPEG_ENCODE_THREADS=2
FFMPEG_FILTER_THREADS=1
MAX_CLIPS=10
FAST_MODE_MAX_CLIPS=5
```

For YouTube OAuth publishing & channel analytics, add your Google Cloud OAuth app keys (`YOUTUBE_GOOGLE_CLIENT_ID`, `YOUTUBE_GOOGLE_CLIENT_SECRET`, `YOUTUBE_TOKEN_ENCRYPTION_KEY`) following [docs/youtube-publishing.md](docs/youtube-publishing.md).

## 2. Start Services

```bash
docker compose up -d --build
```

Check service health:

```bash
docker compose ps
```

## 3. Access Endpoints

- **Clips-Cast-YT Studio**: [http://localhost:3107](http://localhost:3107)
- **Backend REST API & Swagger Docs**: [http://localhost:8000/docs](http://localhost:8000/docs)
- **MCP Endpoint (OpenCode / Claude)**: `http://127.0.0.1:9100/mcp`
