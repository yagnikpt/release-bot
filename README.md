# release_bot

A lightweight Cloudflare Worker that subscribes to a YouTube channel via Google's PubSubHubbub hub and posts new video notifications to Discord and Telegram.

## How it works

- **Webhook verification (`GET /webhook`)** — Validates `hub.topic` against `YOUTUBE_CHANNEL_ID` and echoes `hub.challenge`.
- **Upload notifications (`POST /webhook`)** — Parses incoming Atom XML notifications, ignores entries published more than 14 days ago, deduplicates video IDs in Cloudflare KV (`SEEN_VIDEOS`, 30-day TTL), and sends a rich embed to Discord and a thumbnail card to Telegram.
- **Lease renewal (`scheduled`)** — A daily Cron Trigger (`0 0 * * *`) renews the 5-day PubSubHubbub subscription automatically.

## Configuration

Bindings and triggers are declared in `cloudflare.config.ts`.

| Variable / Binding | Type | Description |
| --- | --- | --- |
| `SEEN_VIDEOS` | KV Namespace | Stores seen `yt:videoId` keys for 30 days |
| `PUBLIC_WORKER_URL` | Text var | Public HTTPS base URL of the deployed Worker |
| `YOUTUBE_CHANNEL_ID` | Secret | YouTube channel ID (`UC...`) |
| `DISCORD_WEBHOOK_URL` | Secret | Discord channel webhook URL |
| `TELEGRAM_BOT_TOKEN` | Secret | Telegram bot token |
| `TELEGRAM_CHANNEL_ID` | Secret | Target Telegram chat or channel ID |

For local development, place secrets in `.dev.vars`:

```env
YOUTUBE_CHANNEL_ID=UC...
DISCORD_WEBHOOK_URL=https://discord.com/api/webhooks/...
TELEGRAM_BOT_TOKEN=...
TELEGRAM_CHANNEL_ID=...
```

## Development & Deployment

```bash
bun install
bun run typecheck
bun run dev
```

Update `PUBLIC_WORKER_URL` in `cloudflare.config.ts` to your live Worker URL, then deploy:

```bash
bun cf auth login
bun cf deploy --secrets-file .dev.vars
```

Trigger the initial PubSubHubbub subscription once deployed:

```bash
curl -X POST https://<your-worker-url>/subscribe
```
