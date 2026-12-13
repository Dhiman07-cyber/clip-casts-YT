# Configuration & Hardware Tuning — Clips-Cast-YT

Every runtime setting in **Clips-Cast-YT** is configured via `.env` (see [.env.example](../.env.example)).

## 1. AI & Transcription Settings

| Variable | Description | Default |
|---|---|---|
| `TRANSCRIPTION_PROVIDER` | `faster_whisper` (CPU INT8 local), `assemblyai`, `soniox`, `whisper`, or `youtube_captions` | `assemblyai` |
| `FASTER_WHISPER_MODEL` | Model size for local transcription (`tiny`, `base`, `small`, `medium`, `large-v3`) | `base` |
| `FASTER_WHISPER_COMPUTE_TYPE` | CTranslate2 quantization (`int8` recommended for CPU) | `int8` |
| `FASTER_WHISPER_CPU_THREADS` | CPU threads per inference (`2` on 4-core hosts, `4`+ on servers) | `2` |
| `LLM` | Primary clip selection model (e.g. `google-gla:gemini-2.5-flash`, `openrouter:...`, `ollama:...`) | configured |
| `DEFAULT_PROCESSING_MODE` | `fast`, `balanced`, or `quality` | `fast` |

## 2. Max Clips, Duration & Upload Limits

| Variable | Description | Default |
|---|---|---|
| `MAX_CLIPS` | Hard cap on generated clips per video task (`1`–`20`) | `10` |
| `FAST_MODE_MAX_CLIPS` | Maximum clips generated in `fast` mode (clamped by `MAX_CLIPS`) | `5` |
| `MAX_VIDEO_DURATION` | Max source video duration in seconds (for hosted metered mode) | `5400` |
| `MAX_VIDEO_UPLOAD_BYTES` | Max local video upload size in bytes | `4000000000` (4 GB) |
| `QUEUED_TASK_TIMEOUT_SECONDS` | Marks orphaned queued jobs as failed after this timeout | `180` |

## 3. Hardware, Concurrency & Thread Budgets

To prevent Docker OOM kills and host CPU starvation when submitting multiple YouTube links simultaneously, tune these settings for your machine:

### 4-Core / 8-Thread Laptop (~3.65–4 GiB Docker RAM — Default)
```env
VIDEO_JOB_USER_CONCURRENCY=2
VIDEO_JOB_TEAM_CONCURRENCY=2
VIDEO_WORKER_MAX_JOBS=2
CLIP_RENDER_CONCURRENCY=1
FFMPEG_ENCODE_THREADS=2
FFMPEG_FILTER_THREADS=1
FASTER_WHISPER_CPU_THREADS=2
OMP_NUM_THREADS=2
OPENBLAS_NUM_THREADS=2
MKL_NUM_THREADS=2
OPENCV_FOR_THREADS_NUM=2
WORKER_CPU_LIMIT=5.5
VIDEO_JOB_DEFER_SECONDS=5
YOUTUBE_UPLOAD_CONCURRENCY=2
```
With this profile, submitting 3–4 links at once runs **2 videos concurrently** (rendering clips sequentially inside each video) while queuing remaining links cleanly in Redis (`video_admission`) and promoting them immediately as slots open.

### High-Spec Workstation / Server (8+ Physical Cores, 16+ GiB RAM)
```env
VIDEO_JOB_USER_CONCURRENCY=4
VIDEO_JOB_TEAM_CONCURRENCY=4
VIDEO_WORKER_MAX_JOBS=4
CLIP_RENDER_CONCURRENCY=2
FFMPEG_ENCODE_THREADS=4
FFMPEG_FILTER_THREADS=2
FASTER_WHISPER_CPU_THREADS=4
OMP_NUM_THREADS=4
OPENCV_FOR_THREADS_NUM=4
WORKER_CPU_LIMIT=
```

## 4. YouTube Publishing & Analytics

| Variable | Description | Default |
|---|---|---|
| `YOUTUBE_GOOGLE_CLIENT_ID` | Google Cloud OAuth Web Client ID | — |
| `YOUTUBE_GOOGLE_CLIENT_SECRET` | Google Cloud OAuth Client Secret | — |
| `YOUTUBE_OAUTH_REDIRECT_URI` | Backend OAuth callback URI | `http://localhost:8000/api/integrations/youtube/oauth/callback` |
| `YOUTUBE_TOKEN_ENCRYPTION_KEY` | 32-byte key for AES-256-GCM token encryption | — |
| `YOUTUBE_DEFAULT_REGION` | ISO-3166 region code for `videoCategories.list` & trending discovery | `IN` |
| `YOUTUBE_UPLOAD_DAILY_QUOTA` | Estimated daily project upload budget | `100` |
| `YOUTUBE_UPLOAD_CONCURRENCY` | Parallel upload jobs in worker | `2` |
