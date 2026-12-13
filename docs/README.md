# Clips-Cast-YT Documentation

Documentation hub for **Clips-Cast-YT Studio**.

## Contents

- [Quick Start](../QUICKSTART.md) — Docker Compose single-command launch and environment setup
- [Setup Guide](./setup.md) — Docker vs. local source development and first-run checks
- [Configuration & Hardware Scaling](./configuration.md) — AI keys, `MAX_CLIPS`, duration/upload caps, and CPU/RAM worker thread tuning
- [YouTube Publishing Center](./youtube-publishing.md) — Google Cloud OAuth setup, multi-channel batch scheduling, captions, and quota handling
- [Architecture Overview](./architecture.md) — Next.js Studio, FastAPI backend, ARQ workers, PostgreSQL, Redis, and FastMCP
- [API Reference](./api-reference.md) — Core task, analytics, YouTube publishing, and API key endpoints
- [Troubleshooting](./troubleshooting.md) — Worker concurrency tuning, Docker memory/CPU checks, YouTube OAuth, and MCP connectivity
- [MCP Server Guide](../mcp/README.md) — Connecting OpenCode and Claude to Clips-Cast-YT
