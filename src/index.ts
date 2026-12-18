import { XMLParser } from "fast-xml-parser";
import { Hono } from "hono";

const HUB_URL = "https://pubsubhubbub.appspot.com/subscribe";
const KV_SEEN_TTL_SECONDS = 60 * 60 * 24 * 30; // 30 days
const MAX_VIDEO_AGE_MS = 1000 * 60 * 60 * 24 * 7; // 7 days (< KV TTL so expired keys never re-trigger on old edits)

interface AtomLink {
  "@_href"?: string;
}

interface AtomAuthor {
  name?: string | number;
  uri?: string;
}

interface FeedEntry {
  "yt:videoId"?: string | number;
  "yt:channelId"?: string;
  title?: string | number;
  link?: AtomLink | AtomLink[];
  author?: AtomAuthor;
  published?: string;
}

interface VideoNotification {
  videoId: string;
  title: string;
  link: string;
  thumbnailUrl: string;
  authorName?: string;
  authorUrl?: string;
  published?: string;
}

const app = new Hono<{ Bindings: Env }>();
const parser = new XMLParser({ ignoreAttributes: false });

function getTopicUrl(channelId: string): string {
  return `https://www.youtube.com/xml/feeds/videos.xml?channel_id=${channelId}`;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function extractVideoLink(entry: FeedEntry, videoId: string): string {
  const linkObj = Array.isArray(entry.link) ? entry.link[0] : entry.link;
  const rawLink = linkObj?.["@_href"] || `https://youtu.be/${videoId}`;
  return rawLink.replace(/^http:\/\//, "https://");
}

async function getThumbnailUrl(videoId: string): Promise<string> {
  const maxResUrl = `https://i.ytimg.com/vi/${videoId}/maxresdefault.jpg`;
  try {
    const res = await fetch(maxResUrl, { method: "HEAD" });
    if (res.ok) return maxResUrl;
  } catch {
    // Fall back to hqdefault.jpg below
  }
  return `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
}

async function sendDiscordNotification(
  webhookUrl: string,
  video: VideoNotification,
): Promise<void> {
  const res = await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      embeds: [
        {
          author: {
            name: video.authorName ? `${video.authorName} • New Video` : "New YouTube Video",
            ...(video.authorUrl ? { url: video.authorUrl } : {}),
          },
          title: video.title,
          url: video.link,
          color: 0xff0000,
          image: { url: video.thumbnailUrl },
          footer: { text: "YouTube" },
          ...(video.published ? { timestamp: video.published } : {}),
        },
      ],
    }),
  });

  if (!res.ok) {
    throw new Error(`Discord webhook failed (${res.status}): ${await res.text()}`);
  }
}

async function sendTelegramNotification(
  botToken: string,
  chatId: string,
  video: VideoNotification,
): Promise<void> {
  const truncatedTitle = video.title.length > 200 ? `${video.title.slice(0, 197)}...` : video.title;
  const lines = [`🎬 <b>New Video Uploaded</b>`, ``, `<b>${escapeHtml(truncatedTitle)}</b>`];
  if (video.authorName) {
    lines.push(`📺 ${escapeHtml(video.authorName.slice(0, 100))}`);
  }
  const caption = lines.join("\n");

  const replyMarkup = {
    inline_keyboard: [[{ text: "▶ Watch on YouTube", url: video.link }]],
  };

  const photoRes = await fetch(`https://api.telegram.org/bot${botToken}/sendPhoto`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      photo: video.thumbnailUrl,
      caption,
      parse_mode: "HTML",
      reply_markup: replyMarkup,
    }),
  });

  if (photoRes.ok) return;

  console.warn(`Telegram sendPhoto failed (${photoRes.status}), falling back to sendMessage`);

  const msgRes = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text: `${caption}\n\n${escapeHtml(video.link)}`,
      parse_mode: "HTML",
      reply_markup: replyMarkup,
      link_preview_options: {
        url: video.link,
        prefer_large_media: true,
      },
    }),
  });

  if (!msgRes.ok) {
    throw new Error(`Telegram sendMessage failed (${msgRes.status}): ${await msgRes.text()}`);
  }
}

app.get("/webhook", (c) => {
  const mode = c.req.query("hub.mode");
  const topic = c.req.query("hub.topic");
  const challenge = c.req.query("hub.challenge");

  if (!challenge || (mode !== "subscribe" && mode !== "unsubscribe")) {
    return c.text("Invalid verification request", 400);
  }

  if (topic !== getTopicUrl(c.env.YOUTUBE_CHANNEL_ID)) {
    return c.text("Unknown topic", 404);
  }

  return c.text(challenge, 200);
});

app.post("/webhook", async (c) => {
  const xml = await c.req.text();
  const parsed = parser.parse(xml);
  const rawEntries = parsed?.feed?.entry as FeedEntry | FeedEntry[] | undefined;

  if (!rawEntries) return c.body(null, 204); // Ignore video deletions or empty feeds

  const entries = Array.isArray(rawEntries) ? rawEntries : [rawEntries];

  for (const entry of entries) {
    const videoId = entry["yt:videoId"] != null ? String(entry["yt:videoId"]) : "";
    if (!videoId) continue;

    // Ignore older videos so expired KV keys never re-trigger on late edits
    const publishedAt = entry.published ? Date.parse(entry.published) : NaN;
    if (!Number.isNaN(publishedAt) && Date.now() - publishedAt > MAX_VIDEO_AGE_MS) {
      continue;
    }

    const alreadySeen = await c.env.SEEN_VIDEOS.get(videoId);
    if (alreadySeen) continue; // Ignore title/description edits and hub retries

    const title = entry.title != null ? String(entry.title) : "Untitled Video";
    const link = extractVideoLink(entry, videoId);
    const thumbnailUrl = await getThumbnailUrl(videoId);
    const video: VideoNotification = {
      videoId,
      title,
      link,
      thumbnailUrl,
      authorName: entry.author?.name != null ? String(entry.author.name) : undefined,
      authorUrl: entry.author?.uri?.replace(/^http:\/\//, "https://"),
      published: !Number.isNaN(publishedAt) ? new Date(publishedAt).toISOString() : undefined,
    };

    const results = await Promise.allSettled([
      sendDiscordNotification(c.env.DISCORD_WEBHOOK_URL, video),
      sendTelegramNotification(c.env.TELEGRAM_BOT_TOKEN, c.env.TELEGRAM_CHANNEL_ID, video),
    ]);

    const failures = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    for (const failure of failures) {
      console.error("Notification delivery failed:", failure.reason);
    }

    // If every channel failed, ask the hub to retry without marking the video as seen
    if (failures.length === results.length) {
      return c.text("Upstream notification delivery failed", 502);
    }

    await c.env.SEEN_VIDEOS.put(videoId, "1", { expirationTtl: KV_SEEN_TTL_SECONDS });
  }

  return c.body(null, 204);
});

async function renewSubscription(env: Env): Promise<void> {
  const body = new URLSearchParams({
    "hub.callback": `${env.PUBLIC_WORKER_URL}/webhook`,
    "hub.topic": getTopicUrl(env.YOUTUBE_CHANNEL_ID),
    "hub.verify": "async",
    "hub.mode": "subscribe",
    "hub.lease_seconds": "432000", // 5 days
  });

  const res = await fetch(HUB_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });

  if (!res.ok) {
    throw new Error(`PubSubHubbub subscribe failed (${res.status}): ${await res.text()}`);
  }
}

// Optional manual trigger route so you can initiate the first subscription via curl
app.post("/subscribe", async (c) => {
  await renewSubscription(c.env);
  return c.text("Subscription request sent");
});

export default {
  fetch: app.fetch,
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(renewSubscription(env));
  },
};
