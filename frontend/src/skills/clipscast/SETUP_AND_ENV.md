# Clips-Cast-YT Setup & Environment Configuration Guide

This guide explains how to connect **OpenCode**, **Claude Code**, **Claude Desktop**, **OpenClaw**, and **Cursor** globally to **Clips-Cast-YT**, and what every environment variable in `.env` controls.

---

## 1. Global MCP Client Setup

First, create an API key inside **Clips-Cast-YT Studio → AI Ecosystem** (`/connect`) or **Settings → API Keys** (`/settings/api-keys`).

### A. OpenCode (`opencode.json`)
- **Global file path:**
  - macOS / Linux: `~/.config/opencode/opencode.json`
  - Windows: `%USERPROFILE%\.config\opencode\opencode.json`
- **Important:** Include `"oauth": false` when using a static `Authorization: Bearer` header so OpenCode does not attempt an OAuth browser flow.

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "clipscast": {
      "type": "remote",
      "url": "http://127.0.0.1:9100/mcp",
      "enabled": true,
      "oauth": false,
      "headers": {
        "Authorization": "Bearer YOUR_API_KEY"
      }
    }
  }
}
```
*(If your OpenCode version expects `mcp.servers`, nest `"clipscast"` under `"mcp": { "servers": { ... } }`.)*

Verify with:
```bash
opencode mcp list
```

### B. Claude Code (`--scope user`)
Register globally in `~/.claude.json` so Clips-Cast-YT works in every directory:
```bash
claude mcp add --transport http --scope user clipscast http://127.0.0.1:9100/mcp --header "Authorization: Bearer YOUR_API_KEY"
```
Verify with `claude mcp list` or `/mcp` inside Claude Code.

### C. Claude Desktop (`claude_desktop_config.json`)
- **Windows:** `%APPDATA%\Claude\claude_desktop_config.json`
- **macOS:** `~/Library/Application Support/Claude/claude_desktop_config.json`
- **Linux:** `~/.config/Claude/claude_desktop_config.json`

```json
{
  "mcpServers": {
    "clipscast": {
      "command": "npx",
      "args": [
        "-y",
        "mcp-remote",
        "http://127.0.0.1:9100/mcp",
        "--allow-http",
        "--header",
        "Authorization:${CLIPSCAST_AUTH}"
      ],
      "env": {
        "CLIPSCAST_AUTH": "Bearer YOUR_API_KEY"
      }
    }
  }
}
```
Completely quit and restart Claude Desktop after saving.

### D. Installing This Full Skill Pack Locally (Optional — Also Bundled Inside MCP!)
The MCP server automatically exposes every skill & guideline document via `clipscast_get_skill_docs` and `clipscast://skills/...` resources. You can also copy the 5 files (`SKILL.md`, `AI_GUIDELINES.md`, `UPLOAD_SCHEDULING_GUIDELINES.md`, `SETUP_AND_ENV.md`, `MCP_TOOLS_REFERENCE.md`) into your assistant's global skills folder:
- **OpenCode:** `~/.config/opencode/skills/clipscast/` (Windows: `%USERPROFILE%\.config\opencode\skills\clipscast\`)
- **Claude Code:** `~/.claude/skills/clipscast/` (Windows: `%USERPROFILE%\.claude\skills\clipscast\`)

---

## 2. Environment Variables (`.env`) Explained

### Hardware, Concurrency & Clipping Limits
| Variable | Meaning | Default / Recommendation |
|---|---|---|
| `COMPOSE_PROJECT_NAME` | Docker Compose project & image prefix | `clipcast` |
| `VIDEO_JOB_USER_CONCURRENCY` | Max parallel video jobs allowed per user | `2` (4-core / 8 GB) or `3–4` (8+ cores) |
| `VIDEO_WORKER_MAX_JOBS` | Max concurrent jobs a single worker pulls from Redis | `2` (4-core) or `4` (workstation) |
| `CLIP_RENDER_CONCURRENCY` | Clips rendered simultaneously per video | `1` (lowest RAM) to `2–4` |
| `FFMPEG_ENCODE_THREADS` | CPU threads per FFmpeg encode process | `2` (bounded) or `4` |
| `FFMPEG_FILTER_THREADS` | Filtergraph threads per FFmpeg process | `1` or `2` |
| `WORKER_CPU_LIMIT` | Docker CPU limit for video worker container | `5.5` (or blank on dedicated host) |
| `MAX_CLIPS` | Default maximum clips generated per video | `10` (up to `20`) |
| `FAST_MODE_MAX_CLIPS` | Maximum clips in `fast` mode | `10` (or `5` on constrained hosts) |

### Transcription & AI Providers
| Variable | Meaning | Options |
|---|---|---|
| `TRANSCRIPTION_PROVIDER` | Speech-to-text engine for transcripts & word captions | `faster_whisper` (local CPU), `assemblyai`, `soniox`, `whisper`, `youtube_captions` |
| `FASTER_WHISPER_MODEL` | Local Whisper model size (`tiny`, `base`, `small`, `medium`) | `base` or `small` |
| `FASTER_WHISPER_COMPUTE_TYPE` | Quantization for CPU speed & memory | `int8` |
| `ASSEMBLY_AI_API_KEY` | Cloud transcription key (if `TRANSCRIPTION_PROVIDER=assemblyai`) | Optional |
| `SONIOX_API_KEY` | Cloud transcription key (if `TRANSCRIPTION_PROVIDER=soniox`) | Optional |
| `LLM` / `AI_EDIT_MODEL` | Backend LLM used in `ai_mode="backend"` (skipped in `ai_mode="external"`) | Gemini / OpenAI / Anthropic / OpenRouter / Ollama |
| `GOOGLE_API_KEY` / `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` / `OPENROUTER_API_KEY` | API key for backend LLM clip intelligence | At least one (or `OLLAMA_BASE_URL`, or use `ai_mode="external"`) |
| `OLLAMA_BASE_URL` | Local Ollama endpoint (e.g. `http://host.docker.internal:11434`) | Optional local AI |

### YouTube Multi-Channel Publishing & OAuth
| Variable | Meaning | Notes |
|---|---|---|
| `YOUTUBE_GOOGLE_CLIENT_ID` | Google Cloud OAuth 2.0 Client ID | Required for YouTube channel connection |
| `YOUTUBE_GOOGLE_CLIENT_SECRET` | Google Cloud OAuth 2.0 Client Secret | Required for YouTube channel connection |
| `YOUTUBE_OAUTH_REDIRECT_URI` | OAuth callback URL | `http://localhost:8000/api/integrations/youtube/oauth/callback` |
| `YOUTUBE_TOKEN_ENCRYPTION_KEY` | 32-byte base64 key encrypting YouTube OAuth tokens at rest | Keep secret; never commit |
| `YOUTUBE_DEFAULT_REGION` | Default 2-letter region for YouTube categories & trends | `IN` (or `US`, `GB`, etc.) |
| `YOUTUBE_UPLOAD_DAILY_QUOTA` | Safety cap for daily YouTube uploads | `100` |
| `YOUTUBE_UPLOAD_CONCURRENCY` | Parallel YouTube upload workers | `3` |

### MCP Server Environment
| Variable | Meaning | Default |
|---|---|---|
| `CLIPSCAST_API_URL` | Backend API URL used by MCP | `http://backend:8000` (Docker) / `http://localhost:8000` (local) |
| `CLIPSCAST_API_KEY` | User API key for stdio MCP mode | From `/connect` |
| `CLIPSCAST_DOWNLOAD_DIR` | Folder where `clipscast_download_clip` saves MP4s | `./downloads` (`MCP_DOWNLOAD_DIR`) |
| `CLIPSCAST_MCP_TRANSPORT` | MCP transport mode | `http` (Docker) or `stdio` (local CLI) |
