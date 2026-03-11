# Whale Alert System

## Overview

pnpm workspace monorepo using TypeScript. Each package manages its own dependencies.
This is a Telegram Whale Monitor Bot for tracking large crypto transfers (whale signals).

## Stack

- **Monorepo tool**: pnpm workspaces
- **Node.js version**: 24
- **Package manager**: pnpm
- **TypeScript version**: 5.9
- **API framework**: Express 5
- **Database**: PostgreSQL + Drizzle ORM
- **Validation**: Zod (`zod/v4`), `drizzle-zod`
- **API codegen**: Orval (from OpenAPI spec)
- **Build**: esbuild (CJS bundle)

## Structure

```text
├── artifacts/              # Deployable applications
│   ├── api-server/         # Express API server (with embedded webhook bot)
│   └── whale-bot/          # Telegram Whale Monitor Bot (polling mode)
├── lib/                    # Shared libraries
│   ├── api-spec/           # OpenAPI spec + Orval codegen config
│   ├── api-client-react/   # Generated React Query hooks
│   ├── api-zod/            # Generated Zod schemas from OpenAPI
│   └── db/                 # Drizzle ORM schema + DB connection
├── scripts/                # Utility scripts (single workspace package)
│   └── src/                # Individual .ts scripts
├── pnpm-workspace.yaml
├── tsconfig.base.json
├── tsconfig.json
└── package.json
```

## Workflow

- **Name**: "Start application"
- **Command**: `PORT=8080 pnpm --filter @workspace/api-server run dev`
- **Port**: 8080 (console mode, backend only)

## Required Environment Variables

- `TELEGRAM_BOT_TOKEN` — Telegram Bot API token (required for bot functionality)
- `PORT` — Set automatically by the workflow command to 8080

## API Server (`artifacts/api-server`)

Express.js API with embedded Telegram bot in webhook mode.

- **Entry**: `src/index.ts`
- **Bot**: Telegram webhook via POST /api/telegram
- **Routes**: `/api/telegram`, `/api/healthz`
- **Bot starts automatically** on server startup if `TELEGRAM_BOT_TOKEN` is set
- Without the token, server still runs but bot functionality is disabled

## Whale Monitor Bot (`artifacts/whale-bot`)

Standalone Telegram bot in polling mode.

- **Entry**: `src/bot.mjs`
- **Telegram Bot**: @Balinasignals_bot
- **Secret required**: `TELEGRAM_BOT_TOKEN`
- **Run**: `pnpm --filter @workspace/whale-bot run dev`

### Features

- Auto-fallback to simulated mode if Binance API fails (HTTP 451 geo-block on Replit)
- Binance public API for crypto prices (BTC, ETH, BNB) with 24h change
- Yahoo Finance for BIST stocks (THYAO, SISE, GARAN, AKBNK, EREGL, KRDMD) with TRY prices
- Per-ticker fallback to simulated prices if Yahoo Finance fails
- RSI (14-period) and MA7/MA25 crossover technical analysis for BTC
- Simulated whale transfers: 500–5000 BTC / 5000–50000 ETH, wallet→exchange routing
- Morning report at 08:00 Turkey time (05:00 UTC via cron)
- 15-minute auto-check cycle for all subscribers

### Bot Commands

| Command | Description |
|---|---|
| `/start` | Welcome message + command list |
| `/subscribe` | Subscribe to auto whale alerts |
| `/unsubscribe` | Unsubscribe from alerts |
| `/prices` | Live crypto prices (Binance or simulated) |
| `/bist` | BIST stock prices (Yahoo Finance or simulated) |
| `/whale` | Manual whale alert |
| `/test_whale` | Forced large simulated transfer (hackathon demo) |
| `/ta` | BTC Technical Analysis (RSI + MA crossover) |
| `/status` | Bot mode, last query, subscriber count |
| `/help` | Full command reference |
