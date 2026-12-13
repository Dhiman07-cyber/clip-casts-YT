# Clips-Cast-YT — YouTube Publishing Center Guide

Clips-Cast-YT includes a multi-channel **YouTube Publishing Center** (`/publishing`) built on the existing FastAPI backend, PostgreSQL database, Redis + `arq` worker queue, and media storage.

---

## 1. Google Cloud Project Setup

1. Open [Google Cloud Console](https://console.cloud.google.com/).
2. Create a new project (or select an existing project) for **Clips-Cast-YT**.
3. Navigate to **APIs & Services → Library**.
4. Search for **YouTube Data API v3** and click **Enable**.

---

## 2. OAuth Consent Screen Configuration

1. Go to **APIs & Services → OAuth consent screen**.
2. Choose **External** (or **Internal** if using a Google Workspace organization).
3. Set the App name to **Clips-Cast-YT** and fill in the required support and developer contact emails.
4. Add only the minimal scopes required for publishing:
   - `https://www.googleapis.com/auth/youtube.upload`
   - `https://www.googleapis.com/auth/youtube.readonly`
   - `https://www.googleapis.com/auth/youtube.force-ssl` (required for uploading `.srt`/`.vtt` subtitle tracks via `captions.insert`)
5. While the OAuth app is in **Testing** mode, add every Google account that owns a target YouTube channel under **Test users**.

---

## 3. OAuth 2.0 Client & Exact Redirect URIs

1. Go to **APIs & Services → Credentials → Create Credentials → OAuth client ID**.
2. Select **Application type: Web application**.
3. Under **Authorized redirect URIs**, add:
   - **Local development:**
     ```text
     http://localhost:8000/api/integrations/youtube/oauth/callback
     ```
   - **Production:**
     ```text
     https://<your-backend-domain>/api/integrations/youtube/oauth/callback
     ```
4. **Authorized JavaScript origins:**
   - **None are required** for this server-side authorization-code flow. If you still choose to list your frontend origins, use `http://localhost:3107` locally and your `https://<your-frontend-domain>` in production.

> **Important:** The backend constructs the OAuth redirect URI exclusively from `YOUTUBE_OAUTH_REDIRECT_URI` (never from untrusted incoming `Host` headers).

---

## 4. Required Environment Variables

Add these variables to your root `.env` (never commit real secrets to Git):

```env
YOUTUBE_GOOGLE_CLIENT_ID=your-google-oauth-client-id.apps.googleusercontent.com
YOUTUBE_GOOGLE_CLIENT_SECRET=your-google-oauth-client-secret
YOUTUBE_OAUTH_REDIRECT_URI=http://localhost:8000/api/integrations/youtube/oauth/callback
YOUTUBE_TOKEN_ENCRYPTION_KEY=generate-a-random-64-hex-or-32-byte-secret
YOUTUBE_DEFAULT_REGION=IN
YOUTUBE_UPLOAD_DAILY_QUOTA=100
YOUTUBE_UPLOAD_CONCURRENCY=2
```

Generate a strong 32-byte hex `YOUTUBE_TOKEN_ENCRYPTION_KEY`:

```bash
python -c "import secrets; print(secrets.token_hex(32))"
```

- `YOUTUBE_TOKEN_ENCRYPTION_KEY` must be a dedicated secret (at least 16 characters; 64 hex chars recommended). Never reuse `YOUTUBE_GOOGLE_CLIENT_SECRET`, `BACKEND_AUTH_SECRET`, `BETTER_AUTH_SECRET`, or `SUPABASE_SERVICE_ROLE_KEY`.
- After updating `.env`, restart `backend`, `worker`, and `cron-worker` (and `frontend` if frontend env vars changed).

---

## 5. Connecting YouTube Channels

### Connect your first channel
1. Open **Publishing** (`/publishing`) → **Connected Channels**.
2. Click **Connect YouTube Channel**.
3. Sign in to Google and approve the requested YouTube permissions.
4. Clips-Cast-YT verifies the channel identity via `channels.list(mine=true)` and stores the encrypted refresh token server-side with AES-256-GCM.

### Connect additional channels (Brand Accounts or separate Google accounts)
1. Click **Connect Another Channel**.
2. Google prompts with `prompt=select_account consent` so you can pick a different Google account or Brand Account.
3. If the authorization returns multiple eligible channels, choose the channel(s) to connect in the **Select Verified YouTube Channels** dialog.
4. Each channel gets its own independent connection record and publishing preferences. Connecting one channel never overwrites another.

---

## 6. Channel Categories, Language, Subtitles & Metadata

- Categories are fetched dynamically from `videoCategories.list(regionCode=IN)` (controlled by `YOUTUBE_DEFAULT_REGION`) and cached in PostgreSQL (`youtube_category_cache`), with standard YouTube categories available immediately even before OAuth setup.
- You can pick a YouTube Category (e.g. Gaming, People & Blogs) and Video Language right when pasting a link or uploading a video on the Home screen, or inside `/publishing`.
- Video Language sets `snippet.defaultLanguage` and `snippet.defaultAudioLanguage` on YouTube.
- Subtitles (`.srt` / `.vtt` upload, inline editing, or auto-generated from a clip's transcript) are uploaded via `captions.insert` after the video upload succeeds (requires `youtube.force-ssl` scope).

---

## 7. Batch Scheduling Workflow

1. Generate clips normally in **Create** (`/`).
2. Open **Publishing** (`/publishing`) → **Batch Builder**.
3. Select one or more ready clips.
4. Select one, multiple, or all connected destination channels (assigning the same clip to 3 channels creates 3 independent YouTube uploads).
5. Configure per-channel schedule settings:
   - **Timezone:** Defaults to `Asia/Kolkata` (all timestamps are stored in UTC).
   - **Mode A — Daily Publishing Window (default):** Publishes within your daily window (e.g. `08:00`–`22:00`) at fixed intervals (`1h`, `2h`, `3h`, `4h`, `6h`, or custom minutes) and rolls remaining clips onto the next permitted day.
   - **Mode B — Continuous Interval:** Schedules across 24 hours without pausing overnight.
   - **Optional Max Uploads / Day:** Caps daily slots per channel.
6. Click **Preview Schedule** to inspect every clip's destination channel, category, local date/time, timezone, and daily quota estimate.
7. Edit any slot or metadata if needed, then click **Confirm Batch** to queue the uploads.

---

## 8. Token Expiry, Disconnect & Error Handling

- **Token Refresh:** The worker automatically refreshes short-lived access tokens using the encrypted refresh token and preserves existing refresh tokens when Google omits a new one.
- **Revoked / Expired Tokens (`invalid_grant`):** Affected channels move to `expired` and pending items pause in `connection_expired`. Click **Reconnect** on the channel card and then retry paused items.
- **Disconnect:** Clicking the disconnect (trash) icon deletes the connection record and attempts token revocation at Google without deleting any already-published videos on YouTube.
- **Channel Mismatch Protection:** Before marking an upload `scheduled` or `published`, the worker verifies that the returned `snippet.channelId` matches the intended destination channel; mismatches are flagged as `needs_attention`.

### Common OAuth & YouTube API Errors

| Error | Cause | Fix |
|---|---|---|
| `redirect_uri_mismatch` | `YOUTUBE_OAUTH_REDIRECT_URI` does not exactly match Google Cloud Console | Copy `http://localhost:8000/api/integrations/youtube/oauth/callback` into Google Cloud Console **Authorized redirect URIs** |
| `access_denied` / `org_internal` / unverified app | Google account is not listed under OAuth **Test users** | Add the channel owner's Google email under **OAuth consent screen → Test users** |
| `invalid_grant` | Refresh token was revoked or expired (e.g. Testing app 7-day expiry) | Click **Reconnect** on the channel card |
| `quotaExceeded` | Daily YouTube Data API upload quota (`YOUTUBE_UPLOAD_DAILY_QUOTA`, default 100 uploads/day) reached | Wait for Pacific midnight quota reset or request a quota increase from Google |
| `uploadLimitExceeded` | Channel-level YouTube upload limit reached | Wait 24 hours before retrying that channel |

---

## 9. Safe Database Migrations

The YouTube Publishing Center migration (`backend/src/migrations/sql/20261212_0001_youtube_publishing_center.sql`) is purely additive and includes PostgreSQL Row Level Security (RLS) policies:

- On backend startup, `init_db()` applies pending files in `backend/src/migrations/sql/` automatically and records them in `schema_migrations`.
- Never run `docker compose down -v` or reset the database.
- Before restarting backend or worker containers, verify there are no active tasks (`SELECT id, status FROM tasks WHERE status IN ('pending','queued','processing');`).

---

## 10. Testing

- **Backend unit & integration tests (mocked Google API, isolated test DB):**
  ```bash
  docker exec -e DATABASE_URL=postgresql+asyncpg://clipscast:clipscast_password@postgres:5432/clipscast_test \
    -e TEST_DATABASE_URL=postgresql+asyncpg://clipscast:clipscast_password@postgres:5432/clipscast_test \
    clipscast-backend /app/.venv/bin/python -m pytest \
    /tmp/tests/unit/test_youtube_publishing_unit.py \
    /tmp/tests/integration/test_youtube_publishing_flow.py -q --no-cov
  ```
- **Frontend lint, typecheck & unit tests:**
  ```bash
  cd frontend
  pnpm run lint
  pnpm run typecheck
  pnpm exec vitest run src/components/publishing/publishing-center.test.tsx
  ```
