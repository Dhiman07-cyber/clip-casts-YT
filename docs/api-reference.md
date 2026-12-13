# API Reference — Clips-Cast-YT

Interactive OpenAPI/Swagger documentation is served live at **[http://localhost:8000/docs](http://localhost:8000/docs)**.

## Core Endpoints

| Area | Method & Path | Purpose |
|---|---|---|
| Health | `GET /health`, `GET /health/db` | Container & PostgreSQL health checks |
| Media Upload | `POST /upload` | Upload local video (`MP4`, `MOV`, `MKV`, `WEBM`) -> returns `upload://...` |
| Clipping Tasks | `POST /tasks/`, `GET /tasks/`, `GET /tasks/{id}` | Create a clipping job, list jobs, fetch status & clips |
| Task Control | `POST /tasks/{id}/cancel`, `/resume`, `DELETE /tasks/{id}` | Cancel, resume, or remove a generation task |
| Clips | `GET /clips/{id}/download`, `POST /clips/{id}/export` | Download raw clip MP4 or export platform preset |
| YouTube Channels | `GET /api/integrations/youtube/oauth/start`, `GET /channels` | Connect OAuth channels & list connected accounts |
| YouTube Publishing | `POST /api/integrations/youtube/batches/preview`, `POST /batches` | Preview schedule timestamps (`confirm=false`) or commit batch (`confirm=true`) |
| YouTube Analytics | `GET /api/integrations/youtube/analytics?days=30` | Uploaded video metrics, Watch Time velocity, Shining Genres, two-way deletion check |
| Trending Finder | `GET /api/integrations/youtube/discover?regionCode=IN&categoryId=20` | Discover high-engagement trending YouTube videos by niche/region |
| Queue Items | `PATCH /api/integrations/youtube/items/{id}`, `DELETE /items/{id}?delete_youtube=true\|false` | Edit metadata/subtitles or remove locally / from both Studio & YouTube |
| API Keys | `GET /api/api-keys`, `POST /api/api-keys`, `DELETE /api/api-keys/{id}` | Manage `sk_...` bearer keys for OpenCode, Claude, and REST automation |
