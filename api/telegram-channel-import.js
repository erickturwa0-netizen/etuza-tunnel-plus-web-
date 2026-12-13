import { createClient } from "@supabase/supabase-js";
import { createDecipheriv } from "node:crypto";
import { TelegramClient } from "teleproto";
import { StringSession } from "teleproto/sessions";
import { telegramProxyTransport } from "../lib/telegram-proxy.js";
import { findCover } from "../lib/cover-sources.js";

function reply(res, status, body) {
  res.setHeader("Cache-Control", "no-store, private");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("X-Content-Type-Options", "nosniff");
  return res.status(status).json(body);
}

function decrypt(value) {
  const [version, iv, data, tag] = String(value || "").split(".");
  if (version !== "v1" || !iv || !data || !tag) throw new Error("Encrypted Telegram setting is invalid");
  const key = Buffer.from(process.env.TELEGRAM_SECRET_ENCRYPTION_KEY || "", "base64");
  if (key.length !== 32) throw new Error("Telegram encryption is not configured");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(data, "base64url")), decipher.final()]).toString("utf8");
}

async function getAdminClient(req) {
  const match = /^Bearer\\s+(.+)$/i.exec(req.headers.authorization || "");
  if (!match) return { error: "Sign in required", status: 401 };
  const url = process.env.VITE_SUPABASE_URL;
  const key = process.env.VITE_SUPABASE_ANON_KEY;
  if (!url || !key) return { error: "Supabase server configuration is missing", status: 503 };
  const accessToken = match[1];
  const client = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { headers: { Authorization: "Bearer " + accessToken } },
  });
  const { data, error } = await client.auth.getUser(accessToken);
  if (error || !data.user) return { error: "Session is invalid or expired", status: 401 };
  if (data.user.app_metadata?.role !== "admin") return { error: "Admin access required", status: 403 };
  return { client, user: data.user };
}

function parseChannel(value) {
  let url;
  try { url = new URL(String(value || "").trim()); } catch { return null; }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (!["t.me", "www.t.me", "telegram.me", "www.telegram.me"].includes(url.hostname.toLowerCase())) return null;
  const parts = url.pathname.split("/").filter(Boolean);
  const channel = parts[0] === "s" ? parts[1] : parts[0];
  if (!channel || channel === "c" || channel.startsWith("+") || channel === "joinchat" || !/^[a-zA-Z0-9_]{5,}$/.test(channel)) return null;
  if (parts.length > (parts[0] === "s" ? 2 : 1)) return null;
  return { username: channel, url: "https://t.me/" + channel };
}

function classifyVideo(message) {
  const media = message?.media;
  const doc = media?.document || null;
  const attrs = Array.isArray(doc?.attributes) ? doc.attributes : [];
  const isVideo = Boolean(media?.video) || attrs.some(a => a?.className === "DocumentAttributeVideo");
  const mime = String(doc?.mimeType || (isVideo ? "video/mp4" : "")).toLowerCase();
  if (!isVideo && !mime.startsWith("video/")) return null;
  const fileAttr = attrs.find(a => a?.className === "DocumentAttributeFilename");
  return { mimeType: mime || "video/mp4", fileName: String(fileAttr?.fileName || "").slice(0, 150) || null };
}

function safeError(error) {
  const value = String(error?.errorMessage || error?.message || "");
  const flood = value.match(/FLOOD_WAIT_(\\d+)/i);
  if (flood) return "Telegram imeweka kikomo cha maombi. Subiri sekunde " + flood[1] + " kisha ujaribu tena.";
  if (/CHANNEL_PRIVATE|CHAT_FORBIDDEN|CHANNEL_INVALID|USERNAME_NOT_OCCUPIED/i.test(value)) return "Channel haipatikani kwa akaunti hii. Hakikisha ni public na akaunti ya Telegram imeunganishwa.";
  if (/AUTH_KEY_UNREGISTERED|SESSION_REVOKED|AUTH_KEY_DUPLICATED/i.test(value)) return "Telegram session imeisha. Unganisha tena Telegram kwenye Admin Panel.";
  return "Imeshindikana kusoma channel. Hakikisha link ni public na jaribu tena.";
}

function titleFrom(message, fileName) {
  const caption = String(message.message || message.text || "").trim();
  const firstLine = caption.split("\\n").map(s => s.trim()).find(Boolean);
  const fromFile = String(fileName || "").replace(/\\.[^.]+$/, "").replace(/[_-]+/g, " ").trim();
  return String(firstLine || fromFile || ("Telegram movie " + message.id)).replace(/^[@#]+/, "").slice(0, 160);
}

async function findCoversForMovies(movies, category) {
  let cursor = 0;
  const workers = Array.from({ length: Math.min(3, movies.length) }, async () => {
    while (cursor < movies.length) {
      const index = cursor++;
      try { movies[index].coverUrl = (await findCover(movies[index].title, category))?.posterUrl || null; }
      catch { movies[index].coverUrl = null; }
    }
  });
  await Promise.all(workers);
}

export const config = { maxDuration: 60 };

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return reply(res, 405, { error: "Method not allowed" });
  }
  const auth = await getAdminClient(req);
  if (auth.error) return reply(res, auth.status, { error: auth.error });

  const body = req.body && typeof req.body === "object" ? req.body : {};
  const channel = parseChannel(body.channelUrl);
  if (!channel) return reply(res, 400, { error: "Weka link ya public Telegram channel, mfano https://t.me/channelname." });
  const limit = Math.max(1, Math.min(50, Math.floor(Number(body.limit) || 20)));
  const offsetId = Math.max(0, Math.floor(Number(body.offsetId) || 0));
  const category = ["movie", "tv_series", "anime"].includes(String(body.category || "")) ? String(body.category) : "movie";

  let client;
  try {
    const { data: settings, error: settingsError } = await auth.client.from("hub_telegram_settings")
      .select("api_id_enc,api_hash_enc,session_enc,status,proxy_enabled,proxy_host,proxy_port,proxy_secret_enc")
      .eq("id", 1).maybeSingle();
    if (settingsError || !settings || settings.status !== "connected" || !settings.session_enc) {
      return reply(res, 409, { error: "Unganisha akaunti ya Telegram kwenye Admin Panel kwanza." });
    }

    const apiId = Number(decrypt(settings.api_id_enc));
    const apiHash = decrypt(settings.api_hash_enc);
    const session = decrypt(settings.session_enc);
    if (!Number.isSafeInteger(apiId) || apiId <= 0 || !/^[a-f0-9]{32}$/i.test(apiHash)) {
      return reply(res, 503, { error: "Telegram API credentials si sahihi. Hifadhi tena API ID/HASH." });
    }

    const transport = telegramProxyTransport(settings);
    client = new TelegramClient(new StringSession(session), apiId, apiHash, {
      connectionRetries: 2,
      ...(transport ? { transport } : {}),
    });
    await client.connect();
    if (!await client.checkAuthorization()) return reply(res, 409, { error: "Telegram session imeisha. Unganisha tena akaunti." });

    const entity = await client.getEntity(channel.username);
    const messages = await client.getMessages(entity, { limit, ...(offsetId ? { offsetId } : {}) });
    const videos = [];
    let lastMessageId = offsetId;
    for (const message of messages || []) {
      if (!message || !message.id) continue;
      lastMessageId = message.id;
      const video = classifyVideo(message);
      if (!video) continue;
      const caption = String(message.message || message.text || "").trim().slice(0, 4000);
      const title = titleFrom(message, video.fileName);
      videos.push({
        id: message.id,
        title,
        description: caption,
        mimeType: video.mimeType,
        fileName: video.fileName,
        sourceUrl: channel.url + "/" + message.id,
      });
    }

    await findCoversForMovies(videos, category);
    let imported = 0;
    let duplicates = 0;
    let failed = 0;
    const results = [];
    for (const movie of videos) {
      const { data: inserted, error: insertError } = await auth.client.from("hub_content").insert({
        title: movie.title,
        description: movie.description,
        content_type: "movie",
        content_category: category,
        cover_url: movie.coverUrl,
        media_url: null,
        download_url: null,
        media_path: null,
        mime_type: movie.mimeType,
        file_name: movie.fileName,
        telegram_source_url: movie.sourceUrl,
        is_published: true,
        created_by: auth.user.id,
      }).select("id").maybeSingle();
      if (insertError?.code === "23505") {
        duplicates++;
        results.push({ title: movie.title, status: "duplicate" });
      } else if (insertError || !inserted) {
        failed++;
        results.push({ title: movie.title, status: "failed" });
      } else {
        imported++;
        results.push({ title: movie.title, status: "imported", coverFound: Boolean(movie.coverUrl) });
      }
    }

    const hasMore = (messages || []).length === limit;
    return reply(res, 200, {
      ok: true,
      channelUrl: channel.url,
      scanned: (messages || []).length,
      videosFound: videos.length,
      imported,
      duplicates,
      failed,
      hasMore,
      nextOffsetId: hasMore ? lastMessageId : null,
      results,
      message: "Movie links na metadata zimehifadhiwa. Video zote zimebaki Telegram; hakuna video iliyopakuliwa au kuhifadhiwa Supabase.",
    });
  } catch (error) {
    return reply(res, 400, { error: safeError(error) });
  } finally {
    if (client) {
      try { await client.disconnect(); } catch { /* ignore disconnect errors */ }
    }
  }
}
