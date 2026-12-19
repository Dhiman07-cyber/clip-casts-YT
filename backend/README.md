# Clips-Cast-YT Backend & Workers

FastAPI API, ARQ async workers (`worker`, `cron-worker`, `ai-worker`), media processing pipeline (`FFmpeg`, `Faster-Whisper`, `OpenCV`), and YouTube Data / Analytics integration.

## Local & Docker Commands

```bash
# Run API locally
uvicorn src.main:app --reload --host 0.0.0.0 --port 8000

# Run bounded video + cron workers
python -m src.workers.run_workers
```

See [../docs/configuration.md](../docs/configuration.md) for all `MAX_CLIPS`, `VIDEO_JOB_USER_CONCURRENCY`, `CLIP_RENDER_CONCURRENCY`, and `FFMPEG_*` tuning flags.
