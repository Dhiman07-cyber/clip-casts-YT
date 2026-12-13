# Repository Guidelines

You are maintaining **Clips-Cast-YT**, a self-hosted AI video clipping studio, niche analytics dashboard, MCP automation hub, and multi-channel YouTube publishing application.

## Public Repository Rules

This repository is public on GitHub (`https://github.com/Dhiman07-cyber/clip-casts-YT`). Commits, PRs, code comments, tests, and documentation must never contain:
- Secrets, API keys, OAuth tokens, `.env` files, or credentials.
- Real user emails, customer/subscription/charge IDs, private IPs, or local scratch media.
- Tests and fixtures should always use synthetic IDs and `example.com` addresses.

## Project Layout

- `frontend/`: Next.js 15 App Router Studio UI (`src/app`, `src/components`, `src/lib`, `prisma/`)
- `backend/`: FastAPI API + async ARQ video/publish/AI workers (`src/api`, `src/services`, `src/repositories`, `src/workers`, `src/media`)
- `mcp/`: Python FastMCP server exposing Clips-Cast-YT & YouTube batch tools to OpenCode, Claude, and MCP clients
- Root: `docker-compose.yml`, `.env.example`, `init.sql`, `README.md`, `QUICKSTART.md`, `CHANGELOG.md`

## Coding & Verification Commands

- Frontend typecheck & lint: `cd frontend && pnpm exec tsc --noEmit --incremental false && pnpm run lint`
- Frontend unit tests: `cd frontend && pnpm run test`
- MCP unit tests: `cd mcp && uv run --with pytest pytest tests -q`
- Docker full stack: `docker compose up -d --build`
- Frontend dependency installation: use `pnpm install --frozen-lockfile` (`frontend/pnpm-workspace.yaml` holds `overrides`).

## Changelog Rule

Update root `CHANGELOG.md` for user-visible changes (newest date first, **New** / **Improved** / **Fixed** category + link) and verify `cd frontend && pnpm exec vitest run src/lib/changelog.test.ts`.
