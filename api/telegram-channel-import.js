import { createClient } from "@supabase/supabase-js";
import { createDecipheriv } from "node:crypto";
import { TelegramClient } from "teleproto";
import { StringSession } from "teleproto/sessions";
import { telegramProxyTransport } from "../lib/telegram-proxy.js";
import { findCover } from "../lib/cover-sources.js";
import { runAgentSchedulerWorker } from "../lib/agent-scheduler.js";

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
  const workerUserId = String(req.headers["x-hub-job-user-id"] || "");
  if (match && (process.env.HUB_IMPORT_WORKER_SECRET || process.env.CRON_SECRET) && match[1] === (process.env.HUB_IMPORT_WORKER_SECRET || process.env.CRON_SECRET) && workerUserId) {
    const workerUrl = process.env.VITE_SUPABASE_URL;
    const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!workerUrl || !serviceKey) return { error: "Supabase worker configuration is missing", status: 503 };
    const workerClient = createClient(workerUrl, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data: workerData, error: workerError } = await workerClient.auth.admin.getUserById(workerUserId);
    if (workerError || !workerData.user || workerData.user.app_metadata?.role !== "admin") return { error: "Import job owner is not an admin", status: 403 };
    return { client: workerClient, user: workerData.user, internalWorker: true };
  }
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

function classifyVideo(message, category = "movie") {
  const media = message?.media;
  const doc = media?.document || null;
  const attrs = Array.isArray(doc?.attributes) ? doc.attributes : [];
  const fileAttr = attrs.find(a => a?.className === "DocumentAttributeFilename");
  const fileName = String(fileAttr?.fileName || "").slice(0, 150) || null;
  const extension = String(fileName || "").split(".").pop().toLowerCase();
  const rawMime = String(doc?.mimeType || "").toLowerCase();
  if (category === "android_game") {
    const extensions = new Set(["apk", "xapk", "apks", "aab"]);
    if (!fileName || !extensions.has(extension)) return null;
    return { mimeType: rawMime || "application/vnd.android.package-archive", fileName, contentType: "game", subCategory: "android_game" };
  }
  if (category === "pc_game") {
    const extensions = new Set(["exe", "msi", "iso", "zip", "rar", "7z", "appimage", "deb", "rpm"]);
    if (!fileName || !extensions.has(extension)) return null;
    return { mimeType: rawMime || "application/octet-stream", fileName, contentType: "game", subCategory: "pc_game" };
  }
  const videoExtensions = new Set(["mp4", "m4v", "mov", "mkv", "webm", "avi", "flv", "ts", "mpeg", "mpg", "3gp", "ogv", "wmv"]);
  const isVideo = Boolean(media?.video) || attrs.some(a => a?.className === "DocumentAttributeVideo");
  const mime = rawMime.startsWith("video/") ? rawMime : (isVideo || videoExtensions.has(extension) ? "video/mp4" : "");
  if (!isVideo && !mime.startsWith("video/") && !videoExtensions.has(extension)) return null;
  return { mimeType: mime || "video/mp4", fileName, contentType: "movie", subCategory: null };
}

function safeError(error) {
  const value = String(error?.errorMessage || error?.message || "");
  const flood = value.match(/FLOOD_WAIT_(\d+)/i);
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
  for (let offset = 0; offset < movies.length; offset += 5) {
    const batch = movies.slice(offset, offset + 5);
    const input = batch.map(movie => ({
      id: String(movie.id),
      title: movie.title,
      file_name: movie.fileName || "",
      caption: String(movie.aiCaption || movie.description || "").slice(0, 280),
    }));
    const prompt = [
      "You are ETUZA HUB's professional movie metadata editor and translator.",
      "Analyze each Telegram video post and return ONLY valid JSON: {\"items\":[{\"id\":string,\"title\":string,\"year\":number|null,\"imdb_id\":string|null,\"description\":string,\"category\":\"movie\"|\"tv_series\"|\"anime\",\"confidence\":number,\"needs_review\":boolean}]}",
      "LANGUAGE RULE: Write the movie title and every description/caption in natural, correct English. If the source caption is Swahili or any other language, translate its useful meaning into English. Never copy non-English promotional captions into the catalogue.",
      "TITLE RULE: The title field must contain ONLY the official English/international movie name. Do not include channel names, adverts, emojis, hashtags, quality/resolution, codec, file extension, franchise labels, season/episode/part labels, or extra commentary. Return the release year separately as year. The app will display the final title as Movie Name (YYYY) when a reliable year is known; otherwise display only the name.",
      "YEAR RULE: Find the original release year from reliable evidence. Never guess or invent a year. If uncertain, use null and set needs_review=true.",
      "IMDb RULE: Return the official IMDb title ID in imdb_id only when you can identify it reliably (format tt followed by 7–9 digits); otherwise return null. This ID enables the final Cinemeta poster fallback.",
      "DESCRIPTION RULE: Translate the useful movie synopsis/details from the Telegram caption into a short, clear English description. Remove channel promotions, download instructions, links, hashtags, emojis, advertisements and unrelated text. If the caption has no reliable movie description, return an empty string. Do not put the year or technical metadata in description.",
      "Use the Telegram caption and filename as evidence. Prefer the official English release title. Do not translate proper titles literally when an official English title exists. Keep different films separate.",
      "The selected category is " + selectedCategory + ". Change it only when the evidence clearly proves another supported category.",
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
        signal: AbortSignal.timeout(15000),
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
        movie.imdbId = /^tt\d{7,9}$/i.test(String(item.imdb_id || "")) ? String(item.imdb_id) : "";
        const year = Number(item.year);
        const cleanName = item.title.trim().replace(/\s+/g, " ").replace(/\s*\(?(?:18|19|20|21)\d{2}\)?\s*$/, "").trim().slice(0, 140);
        const validYear = Number.isInteger(year) && year >= 1888 && year <= new Date().getFullYear() + 2;
        movie.title = validYear ? cleanName + " (" + year + ")" : cleanName;
        // Never store the source caption verbatim: it may be in a different language or contain promotions.
        movie.description = typeof item.description === "string" ? item.description.trim().slice(0, 1200) : "";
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

async function runBackgroundWorker(req, res) {
  const secret = process.env.HUB_IMPORT_WORKER_SECRET || process.env.CRON_SECRET;
  const auth = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || "");
  if (!secret || !auth || auth[1] !== secret) return reply(res, 401, { error: "Unauthorized" });

  const url = process.env.VITE_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !serviceKey) return reply(res, 503, { error: "Supabase worker configuration is missing" });
  const db = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });

  let claimed = 0;
  let processed = 0;
  const outcomes = [];
  try {
    for (let jobIndex = 0; jobIndex < 1; jobIndex++) {
      const { data: jobs, error: claimError } = await db.rpc("claim_hub_import_job");
      if (claimError) throw claimError;
      const job = Array.isArray(jobs) ? jobs[0] : null;
      if (!job) break;
      claimed++;

      if (!["movie", "android_game", "pc_game"].includes(job.category)) {
        await db.from("hub_import_jobs").update({
          status: "failed",
          last_error: "Worker inasaidia Movies, Android Games na PC Games pekee.",
          lease_expires_at: null,
          updated_at: new Date().toISOString(),
        }).eq("id", job.id);
        outcomes.push({ id: job.id, status: "failed", reason: "unsupported_category" });
        continue;
      }

      const watching = Boolean(job.completed_at);
      let cursor = Number(job.cursor_message_id) || 0;
      let scanned = 0, recognized = 0, imported = 0, duplicates = 0, failed = 0, aiProcessed = 0;
      let finished = false;
      let lastError = null;
      let followStartedAt = null;
      try {
        for (let batch = 0; batch < 3; batch++) {
          const host = String(req.headers["x-forwarded-host"] || req.headers.host || "").split(",")[0].trim();
          if (!host) throw new Error("Missing worker host");
          const requestBody = watching
            ? { channelUrl: job.channel_url, category: job.category, limit: 5, minId: cursor, followMode: true }
            : { channelUrl: job.channel_url, category: job.category, limit: 5, offsetId: cursor };
          const response = await fetch("https://" + host + "/api/telegram-channel-import", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: "Bearer " + secret,
              "x-hub-job-user-id": job.created_by,
            },
            body: JSON.stringify(requestBody),
            signal: AbortSignal.timeout(25000),
          });
          const payload = await response.json().catch(() => ({}));
          if (!response.ok) throw new Error(String(payload.error || "Telegram batch failed").slice(0, 300));
          scanned += Number(payload.scanned) || 0;
          recognized += Number(payload.videosFound) || 0;
          imported += Number(payload.imported) || 0;
          duplicates += Number(payload.duplicates) || 0;
          failed += Number(payload.failed) || 0;
          aiProcessed += Number(payload.aiProcessed) || 0;
          const next = Number(payload.nextOffsetId) || 0;
          if (watching) {
            const previousCursor = cursor;
            const latestMessageId = Number(payload.latestMessageId) || 0;
            if (latestMessageId > cursor) cursor = latestMessageId;
            finished = !payload.hasMore || !latestMessageId || latestMessageId <= previousCursor;
          } else {
            finished = !payload.hasMore || !next || next === cursor;
            if (next) cursor = next;
          }
          processed++;
          if (finished) break;
        }

        // A completed history import transitions into lightweight new-post monitoring.
        // Probe the channel's current head once, so older existing posts are not re-imported.
        if (!lastError && !watching && finished) {
          const host = String(req.headers["x-forwarded-host"] || req.headers.host || "").split(",")[0].trim();
          const latestResponse = await fetch("https://" + host + "/api/telegram-channel-import", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: "Bearer " + secret,
              "x-hub-job-user-id": job.created_by,
            },
            body: JSON.stringify({ channelUrl: job.channel_url, category: job.category, limit: 1, latestOnly: true }),
            signal: AbortSignal.timeout(25000),
          });
          const latestPayload = await latestResponse.json().catch(() => ({}));
          if (!latestResponse.ok) throw new Error(String(latestPayload.error || "Telegram latest-post check failed").slice(0, 300));
          cursor = Number(latestPayload.latestMessageId) || 0;
          followStartedAt = new Date().toISOString();
        }
      } catch (error) {
        lastError = String(error?.message || "Worker batch failed").slice(0, 500);
      }

      const followActive = watching || (!watching && Boolean(followStartedAt) && !lastError);
      const update = {
        cursor_message_id: cursor,
        scanned_count: Number(job.scanned_count || 0) + scanned,
        recognized_count: Number(job.recognized_count || 0) + recognized,
        imported_count: Number(job.imported_count || 0) + imported,
        duplicate_count: Number(job.duplicate_count || 0) + duplicates,
        failed_count: Number(job.failed_count || 0) + failed,
        ai_processed_count: Number(job.ai_processed_count || 0) + aiProcessed,
        status: lastError ? "queued" : followActive ? "running" : "queued",
        last_error: lastError,
        retry_after: lastError ? new Date(Date.now() + 60000).toISOString() : null,
        lease_expires_at: null,
        heartbeat_at: new Date().toISOString(),
        completed_at: followActive ? (job.completed_at || followStartedAt) : null,
        updated_at: new Date().toISOString(),
      };
      const { error: updateError } = await db.from("hub_import_jobs").update(update).eq("id", job.id);
      if (updateError) throw updateError;
      outcomes.push({ id: job.id, status: update.status, scanned, imported, duplicates, failed, finished, error: lastError });
    }
    let agentScheduler = { claimed: 0, outcomes: [] };
    try {
      agentScheduler = await runAgentSchedulerWorker(db, secret);
    } catch (schedulerError) {
      console.warn("[agent-worker] scheduler_dispatch_failed", {
        code: String(schedulerError?.message || "SCHEDULE_DISPATCH_FAILED").slice(0, 100),
      });
    }
    return reply(res, 200, { ok: true, claimed, batchesProcessed: processed, outcomes, agentScheduler });
  } catch (error) {
    return reply(res, 500, { error: String(error?.message || "Worker failed").slice(0, 500) });
  }
}

export default async function handler(req, res) {
  const cronAuth = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || "");
  const workerSecret = process.env.HUB_IMPORT_WORKER_SECRET || process.env.CRON_SECRET;
  if (req.method === "GET" || (req.method === "POST" && cronAuth && workerSecret && cronAuth[1] === workerSecret && !req.headers["x-hub-job-user-id"])) return runBackgroundWorker(req, res);
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return reply(res, 405, { error: "Method not allowed" });
  }
  const auth = await getAdminClient(req);
  if (auth.error) return reply(res, auth.status, { error: auth.error });

  const body = req.body && typeof req.body === "object" ? req.body : {};
  const channel = parseChannel(body.channelUrl);
  if (!channel) return reply(res, 400, { error: "Weka link ya public Telegram channel, mfano https://t.me/channelname." });
  const limit = Math.max(1, Math.min(5, Math.floor(Number(body.limit) || 5)));
  const offsetId = Math.max(0, Math.floor(Number(body.offsetId) || 0));
  const category = ["movie", "tv_series", "anime", "android_game", "pc_game"].includes(String(body.category || "")) ? String(body.category) : "movie";
  const manualCoverUrl = typeof body.coverUrl === "string" && /^https:\/\//i.test(body.coverUrl) ? body.coverUrl : null;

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
    const latestOnly = body.latestOnly === true;
    const minId = Math.max(0, Math.floor(Number(body.minId) || 0));
    const followMode = body.followMode === true;
    const messages = latestOnly
      ? await client.getMessages(entity, { limit: 1 })
      : followMode
        ? await client.getMessages(entity, { limit, minId, reverse: true })
        : await client.getMessages(entity, { limit, ...(offsetId ? { offsetId } : {}) });
    const latestMessageId = (messages || []).reduce((max, message) => Math.max(max, Number(message?.id) || 0), 0);
    if (latestOnly) {
      return reply(res, 200, { ok: true, channelUrl: channel.url, latestMessageId });
    }
    const videos = [];
    let lastMessageId = offsetId;
    for (const message of messages || []) {
      if (!message || !message.id) continue;
      lastMessageId = message.id;
      const video = classifyVideo(message, category);
      if (!video) continue;
      const caption = String(message.message || message.text || "").trim().slice(0, 4000);
      const title = titleFrom(message, video.fileName);
      videos.push({
        id: message.id,
        title,
        description: "",
        aiCaption: caption,
        mimeType: video.mimeType,
        fileName: video.fileName,
        sourceUrl: channel.url + "/" + message.id,
      });
    }

    const ai = category === "movie" ? await enrichWithEtuzaAI(auth.client, auth.user, videos, category) : { used: false, processed: 0, error: null };
    for (const movie of videos) movie.category = movie.category || category;
    let coverCursor = 0;
    const coverWorkers = Array.from({ length: Math.min(3, videos.length) }, async () => {
      while (coverCursor < videos.length) {
        const index = coverCursor++;
        try { videos[index].coverUrl = category === "movie" ? ((await findCover(videos[index].title, videos[index].category, videos[index].imdbId))?.posterUrl || manualCoverUrl || null) : manualCoverUrl || null; }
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
        results.push({ title: movie.title, status: "failed", errorCode: insertError?.code || null, errorMessage: String(insertError?.message || "Database insert failed").slice(0, 220), aiStatus: movie.aiStatus || "original" });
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
      latestMessageId,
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
