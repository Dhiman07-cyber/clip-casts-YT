# PC-Aware Setup Prompts (Windows & macOS)

Use these self-contained prompts with **OpenCode** (or any terminal AI assistant) to clone **Clips-Cast-YT**, detect your machine's exact OS, CPU cores, and RAM, configure `.env` + Docker Compose without hardcoded paths, and connect MCP cleanly.

---

## Prompt 1: Windows (OpenCode + Docker Desktop)

```text
Set up Clips-Cast-YT Studio from scratch on my Windows PC inside %USERPROFILE%\Desktop\clip-casts-YT and connect it to OpenCode via MCP.

Follow these steps in order:

1. Check Prerequisites & Hardware Specs
   - Verify `git`, `docker` (Docker Desktop running), `node`, and `python` are installed.
   - Check my CPU cores, logical threads, and Docker VM RAM (`docker info --format "CPUs={{.NCPU}} Mem={{.MemTotal}}"`).

2. Clone Repository & Create `.env`
   - `cd %USERPROFILE%\Desktop`
   - `git clone https://github.com/Dhiman07-cyber/clip-casts-YT.git`
   - `cd clip-casts-YT`
   - `copy .env.example .env`

3. Configure `.env` According to My Hardware
   - Set `MCP_DOWNLOAD_DIR` to a real local folder on my PC (e.g. `%USERPROFILE%\Downloads\ClipsCast`), creating it if needed.
   - Set `BACKEND_CPU_ONLY=true` and `BACKEND_PLATFORM=linux/amd64`.
   - Choose transcription & LLM:
     - Local CPU transcription: `TRANSCRIPTION_PROVIDER=faster_whisper`, `FASTER_WHISPER_MODEL=base`, `FASTER_WHISPER_COMPUTE_TYPE=int8`
     - Or cloud transcription: `TRANSCRIPTION_PROVIDER=assemblyai` with `ASSEMBLY_AI_API_KEY=...`
     - LLM: set `GOOGLE_API_KEY=...` (or `OLLAMA_BASE_URL=http://host.docker.internal:11434/v1` and `LLM=ollama:<model>`).
   - Tune concurrency safely for my Docker RAM/CPU:
     - If Docker RAM <= 4 GiB or <= 4 physical cores:
       `VIDEO_JOB_USER_CONCURRENCY=2`, `VIDEO_WORKER_MAX_JOBS=2`, `CLIP_RENDER_CONCURRENCY=1`, `FFMPEG_ENCODE_THREADS=2`, `FFMPEG_FILTER_THREADS=1`, `FASTER_WHISPER_CPU_THREADS=2`, `OMP_NUM_THREADS=2`, `OPENCV_FOR_THREADS_NUM=2`, `WORKER_CPU_LIMIT=5.5`
     - If Docker RAM >= 12 GiB and >= 8 physical cores:
       `VIDEO_JOB_USER_CONCURRENCY=4`, `VIDEO_WORKER_MAX_JOBS=4`, `CLIP_RENDER_CONCURRENCY=2`, `FFMPEG_ENCODE_THREADS=4`, `FFMPEG_FILTER_THREADS=2`, `FASTER_WHISPER_CPU_THREADS=4`, `OMP_NUM_THREADS=4`, `OPENCV_FOR_THREADS_NUM=4`

4. Build, Start & Verify
   - Run `docker compose up -d --build`
   - Verify `http://localhost:3107` (Studio UI), `http://127.0.0.1:8000/health`, and `http://127.0.0.1:9100/mcp` are healthy.

5. Connect OpenCode MCP
   - Add `http://127.0.0.1:9100/mcp` to `%USERPROFILE%\.config\opencode\opencode.json` (preserving any existing config) and confirm `clip-casts-yt` tools are available.
```

---

## Prompt 2: macOS (OpenCode + Apple Silicon / Intel + Local Ollama)

```text
Set up Clips-Cast-YT Studio from scratch on my Mac inside ~/Desktop/clip-casts-YT using my local Ollama AI and connect it to OpenCode via MCP.

Follow these steps in order:

1. Check Prerequisites & Hardware Specs
   - Verify `git`, `docker` (Docker Desktop running), `node`, `python3`, and `ollama` are installed.
   - Detect Apple Silicon (`arm64`) vs Intel (`x86_64`) and check RAM + `docker info --format "CPUs={{.NCPU}} Mem={{.MemTotal}}"`.
   - Run `ollama list` to get my installed model tag (e.g. `qwen3.5:9b`) and ensure Ollama is reachable from Docker:
     `launchctl setenv OLLAMA_HOST "0.0.0.0:11434"` (restart Ollama if needed).

2. Clone Repository & Create `.env`
   - `cd ~/Desktop`
   - `git clone https://github.com/Dhiman07-cyber/clip-casts-YT.git`
   - `cd clip-casts-YT`
   - `cp .env.example .env`
   - `mkdir -p ~/Downloads/ClipsCast`

3. Configure `.env` According to My Mac Specs (Local Ollama, No Google API Key)
   - `MCP_DOWNLOAD_DIR=~/Downloads/ClipsCast` (or `./downloads`)
   - `BACKEND_CPU_ONLY=true`
   - `BACKEND_PLATFORM=linux/arm64` (use `linux/amd64` on Intel Mac)
   - `TRANSCRIPTION_PROVIDER=faster_whisper`, `FASTER_WHISPER_MODEL=base`, `FASTER_WHISPER_COMPUTE_TYPE=int8`
   - `LLM=ollama:<MY_QWEN_MODEL_TAG>`
   - `OLLAMA_BASE_URL=http://host.docker.internal:11434/v1`
   - Leave `GOOGLE_API_KEY=` blank.
   - Tune concurrency for my Mac's RAM/CPU:
     - 16–24+ GB RAM / Apple Silicon:
       `VIDEO_JOB_USER_CONCURRENCY=3`, `VIDEO_WORKER_MAX_JOBS=3`, `CLIP_RENDER_CONCURRENCY=2`, `FFMPEG_ENCODE_THREADS=4`, `FFMPEG_FILTER_THREADS=2`, `FASTER_WHISPER_CPU_THREADS=4`, `OMP_NUM_THREADS=4`, `OPENCV_FOR_THREADS_NUM=4`
     - 8 GB RAM:
       `VIDEO_JOB_USER_CONCURRENCY=1`, `VIDEO_WORKER_MAX_JOBS=1`, `CLIP_RENDER_CONCURRENCY=1`, `FFMPEG_ENCODE_THREADS=2`, `FFMPEG_FILTER_THREADS=1`, `FASTER_WHISPER_CPU_THREADS=2`

4. Build, Start & Verify
   - Run `docker compose up -d --build`
   - Verify `http://localhost:3107` (Studio UI), `http://127.0.0.1:8000/health`, and `http://127.0.0.1:9100/mcp` are healthy.

5. Connect OpenCode MCP
   - Add `http://127.0.0.1:9100/mcp` to `~/.config/opencode/opencode.json` (preserving any existing config) and confirm `clip-casts-yt` tools are available.
```
