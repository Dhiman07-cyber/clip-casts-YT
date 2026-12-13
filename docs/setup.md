# Setup Guide — Clips-Cast-YT

## Docker Setup (Recommended)

1. Clone the repository:
   ```bash
   git clone https://github.com/Dhiman07-cyber/clip-casts-YT.git
   cd clip-casts-YT
   cp .env.example .env
   ```
2. Configure `.env` with your transcription settings (`TRANSCRIPTION_PROVIDER=faster_whisper` or `assemblyai`/`soniox`), an LLM API key (`GOOGLE_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, or `OPENROUTER_API_KEY`), and optional YouTube OAuth keys (`YOUTUBE_GOOGLE_CLIENT_ID`, `YOUTUBE_GOOGLE_CLIENT_SECRET`, `YOUTUBE_TOKEN_ENCRYPTION_KEY`).
3. Start the stack:
   ```bash
   docker compose up -d --build
   ```
4. Open [http://localhost:3107](http://localhost:3107). The backend API runs at [http://localhost:8000](http://localhost:8000) and MCP runs at `http://127.0.0.1:9100/mcp`.

## Local Development (Without Docker Build for Frontend)

- **Frontend**:
  ```bash
  cd frontend
  pnpm install --frozen-lockfile
  pnpm run dev
  ```
- **MCP Tests**:
  ```bash
  cd mcp
  uv run --with pytest pytest tests -q
  ```
- **Frontend Checks**:
  ```bash
  cd frontend
  pnpm exec tsc --noEmit --incremental false
  pnpm run lint
  pnpm run test
  ```
