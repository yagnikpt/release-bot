import { bindings, defineConfig, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig(({ mode }) => ({
  worker: {
    name: "release_bot",
    compatibilityDate: "2026-12-10",
    entrypoint,
    triggers: [triggers.scheduled({ schedule: "0 0 * * *" })],
    env: {
      SEEN_VIDEOS: bindings.kv(),
      DISCORD_WEBHOOK_URL: bindings.secret(),
      YOUTUBE_CHANNEL_ID: bindings.secret(),
      PUBLIC_WORKER_URL:
        mode === "production" ? bindings.secret() : bindings.text("http://localhost:5173"),
      TELEGRAM_BOT_TOKEN: bindings.secret(),
      TELEGRAM_CHANNEL_ID: bindings.secret(),
    },
    observability: {
      enabled: true,
    },
  },
}));
