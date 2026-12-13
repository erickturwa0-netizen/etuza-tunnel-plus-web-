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
  const match = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || "");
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
  const firstLine = caption.split(/\r?\n/).map(s => s.trim()).find(Boolean);
  const fromFile = String(fileName || "").replace(/\.[^.]+$/, "").replace(/[_-]+/g, " ").trim();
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

function aiReplyText(payload) {
  if (typeof payload?.reply === "string") return payload.reply;
  if (typeof payload?.response === "string") return payload.response;
  if (typeof payload?.output === "string") return payload.output;
  const content = payload?.choices?.[0]?.message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map(part => part?.text || "").join("");
  return "";
}

function parseAiItems(value) {
  const text = String(value || "").replace(/\x60{3}(?:json)?/gi, "").trim();
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("AI_JSON_NOT_FOUND");
  const parsed = JSON.parse(text.slice(start, end + 1));
  return Array.isArray(parsed.items) ? parsed.items : [];
}

async function enrichWithEtuzaAI(client, user, movies, selectedCategory) {
  if (!movies.length) return { used: false, processed: 0, error: null };
  const { data: settings, error: settingsError } = await client.from("ai_settings")
    .select("enabled,provider,base_url,default_model,enabled_models").eq("id", 1).single();
  if (settingsError || !settings || !settings.enabled) {
    return { used: false, processed: 0, error: settingsError ? "AI_SETTINGS_UNAVAILABLE" : "AI_DISABLED" };
  }
  const model = settings.default_model;
  const enabledModels = Array.isArray(settings.enabled_models) ? settings.enabled_models : [];
  if (!model || !enabledModels.includes(model)) return { used: false, processed: 0, error: "AI_MODEL_NOT_ENABLED" };

  let processed = 0;
  let used = false;
  const errors = [];
  // Small AI batches keep the configured provider request within safe URL/context limits.
  for (let offset = 0; offset < movies.length; offset += 8) {
    const batch = movies.slice(offset, offset + 8);
    const input = batch.map(movie => ({
      id: String(movie.id),
      title: movie.title,
      file_name: movie.fileName || "",
      caption: String(movie.description || "").slice(0, 280),
    }));
    const prompt = [
      "You are ETUZA HUB's professional movie and TV metadata researcher.",
      "Analyze these Telegram video posts and return ONLY valid JSON: {\"items\":[{\"id\":string,\"title\":string,\"year\":number|null,\"franchise\":string|null,\"installment\":string|null,\"part\":string|null,\"season\":number|null,\"episode\":number|null,\"description\":string,\"category\":\"movie\"|\"tv_series\"|\"anime\",\"confidence\":number,\"needs_review\":boolean}]}",
      "Write every cleaned title in clear English. Prefer the official English/international release title; do not translate a proper title literally when an official English title exists. Remove channel names, adverts, emojis, hashtags, codec names, resolutions, file extensions and unrelated promotional text.",
      "Identify the correct release year. For sequels and franchises, identify the correct official installment and full official sequel title, not just a guessed Part number. Examples of style: The Fast and the Furious (2001); 2 Fast 2 Furious (2003); Tokyo Drift (2006). Keep distinct movies as distinct records.",
      "For a multi-part film, use the official title and fill franchise, installment and part when supported by evidence. For TV, identify season and episode only when evidence supports them. Do not confuse movie sequel numbers with seasons or episodes.",
      "Use the Telegram caption and filename as primary evidence. You may use well-known public movie knowledge to resolve the official English title and year, but never invent a year, part, season, episode, plot or franchise. If uncertain, preserve the best identifiable title, set needs_review=true and lower confidence.",
      "Return a short English description only when supported by the caption or reliable known metadata. If no reliable description is available, return an empty string.",
      "The selected channel category is " + selectedCategory + ". Change category only if evidence clearly proves another supported type.",
      "Input posts: " + JSON.stringify(input),
    ].join("\n");

    const started = Date.now();
    let status = "error";
    let responseText = "";
    let errorCode = null;
    try {
      const endpoint = new URL(settings.base_url);
      endpoint.searchParams.set("text", prompt);
      endpoint.searchParams.set("model", model);
      const upstream = await fetch(endpoint.toString(), {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(38000),
      });
      const raw = await upstream.text();
      let data;
      try { data = JSON.parse(raw); } catch { throw new Error("UPSTREAM_INVALID_JSON"); }
      if (!upstream.ok || data?.success === false) throw new Error("UPSTREAM_HTTP_" + upstream.status);
      responseText = aiReplyText(data);
      if (!responseText) throw new Error("UPSTREAM_EMPTY_REPLY");
      const aiItems = parseAiItems(responseText);
      const byId = new Map(aiItems.map(item => [String(item.id), item]));
      for (const movie of batch) {
        const item = byId.get(String(movie.id));
        if (!item || typeof item.title !== "string" || !item.title.trim()) {
          movie.aiStatus = "review";
          continue;
        }
        const confidence = Math.max(0, Math.min(1, Number(item.confidence) || 0));
        const year = Number(item.year);
        let title = item.title.trim().replace(/\s+/g, " ").slice(0, 160);
        if (Number.isInteger(year) && year >= 1888 && year <= new Date().getFullYear() + 2 &&
            !new RegExp("\\b" + year + "\\b").test(title)) {
          title += " (" + year + ")";
        }
        movie.title = title;
        const description = typeof item.description === "string" ? item.description.trim().slice(0, 2500) : "";
        const details = [];
        if (Number.isInteger(year) && year >= 1888 && year <= new Date().getFullYear() + 2) details.push("Release year: " + year);
        if (typeof item.franchise === "string" && item.franchise.trim()) details.push("Franchise: " + item.franchise.trim().slice(0, 120));
        if (typeof item.installment === "string" && item.installment.trim()) details.push("Installment: " + item.installment.trim().slice(0, 80));
        if (typeof item.part === "string" && item.part.trim()) details.push("Part: " + item.part.trim().slice(0, 80));
        if (Number.isInteger(Number(item.season)) && Number(item.season) > 0) details.push("Season: " + Number(item.season));
        if (Number.isInteger(Number(item.episode)) && Number(item.episode) > 0) details.push("Episode: " + Number(item.episode));
        movie.description = [details.join(" · "), description || String(movie.description || "").slice(0, 1800)].filter(Boolean).join("\n").slice(0, 4000);
        if (["movie", "tv_series", "anime"].includes(item.category) && confidence >= 0.78) movie.category = item.category;
        movie.aiConfidence = confidence;
        movie.aiStatus = item.needs_review === true || confidence < 0.72 ? "review" : "cleaned";
        processed++;
      }
      status = "success";
      used = true;
    } catch (error) {
      errorCode = error instanceof Error ? error.message.slice(0, 120) : "AI_ERROR";
      errors.push(errorCode);
      for (const movie of batch) if (!movie.aiStatus) movie.aiStatus = "review";
    }
    await client.from("ai_usage_logs").insert({
      user_id: user.id,
      model,
      provider: settings.provider || "viscodev",
      status,
      latency_ms: Date.now() - started,
      prompt_chars: prompt.length,
      response_chars: responseText.length,
      error_code: errorCode,
    });
  }
  return { used, processed, error: errors.length ? Array.from(new Set(errors)).join(",") : null };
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

    const ai = await enrichWithEtuzaAI(auth.client, auth.user, videos, category);
    for (const movie of videos) movie.category = movie.category || category;
    let coverCursor = 0;
    const coverWorkers = Array.from({ length: Math.min(3, videos.length) }, async () => {
      while (coverCursor < videos.length) {
        const index = coverCursor++;
        try { videos[index].coverUrl = (await findCover(videos[index].title, videos[index].category))?.posterUrl || null; }
        catch { videos[index].coverUrl = null; }
      }
    });
    await Promise.all(coverWorkers);
    let imported = 0;
    let duplicates = 0;
    let failed = 0;
    const results = [];
    for (const movie of videos) {
      const { data: inserted, error: insertError } = await auth.client.from("hub_content").insert({
        title: movie.title,
        description: movie.description,
        content_type: "movie",
        content_category: movie.category,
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
        results.push({ title: movie.title, status: "duplicate", aiStatus: movie.aiStatus || "original" });
      } else if (insertError || !inserted) {
        failed++;
        results.push({ title: movie.title, status: "failed", aiStatus: movie.aiStatus || "original" });
      } else {
        imported++;
        results.push({ title: movie.title, status: "imported", coverFound: Boolean(movie.coverUrl), aiStatus: movie.aiStatus || "original", aiConfidence: movie.aiConfidence ?? null });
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
      aiEnhanced: ai.used,
      aiProcessed: ai.processed,
      aiWarning: ai.error,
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
