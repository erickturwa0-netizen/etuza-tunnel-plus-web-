import { createClient } from "@supabase/supabase-js";
import { waitUntil } from "@vercel/functions";
import { createDecipheriv, randomUUID } from "node:crypto";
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

function isPosterImage(message) {
  const media = message?.media;
  if (!media) return false;
  if (media.className === "MessageMediaPhoto") return true;
  const mime = String(media.document?.mimeType || "").toLowerCase();
  return mime.startsWith("image/");
}

async function saveTelegramPoster(client, db, message, channelUsername) {
  if (!message || !isPosterImage(message)) return null;
  const raw = await client.downloadMedia(message, {});
  if (!raw) return null;
  const bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  if (!bytes.length || bytes.length > 8 * 1024 * 1024) return null;

  const detectedMime = String(message.media?.document?.mimeType || "").split(";")[0].toLowerCase();
  const contentType = ["image/jpeg", "image/png", "image/webp", "image/gif"].includes(detectedMime)
    ? detectedMime
    : "image/jpeg";
  const extension = ({ "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif" })[contentType];
  const path = "covers/telegram-channel/" + channelUsername + "/" + randomUUID() + "." + extension;
  const { error } = await db.storage.from("hub-covers").upload(path, bytes, {
    contentType,
    upsert: false,
    cacheControl: "31536000",
  });
  if (error) throw error;
  return db.storage.from("hub-covers").getPublicUrl(path).data.publicUrl || null;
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

const MAX_IMPORT_RETRIES = 8;
const MAX_IMPORT_BATCH_SIZE = 5;

function retryAttemptsFromJob(job) {
  const match = String(job?.last_error || "").match(/\[ETUZA_RETRY:(\d+)\/\d+\]/i);
  return Math.max(0, Number(match?.[1]) || 0);
}

function importRetryPlan(job, errorMessage) {
  const message = String(errorMessage || "Import batch failed").slice(0, 420);
  const previous = String(job?.last_error || "").match(/\[ETUZA_RETRY:(\d+)\/\d+\]/i);
  const attempts = Math.max(0, Number(previous?.[1]) || 0) + 1;

  // These require human action (fresh Telegram login, correct credentials or access).
  // Only explicit authentication, configuration, or access-denied messages are permanent.
  // The generic safeError text mentions a public channel but can represent transient Telegram network failures.
  const permanent = /session imeisha|session.*invalid|sign in required|admin access required|unauthorized|telegram encryption is not configured|encrypted telegram setting is invalid|telegram api credentials si sahihi|channel haipatikani kwa akaunti hii|supabase (?:server|worker) configuration is missing|import job owner is not an admin|worker secret haijawekwa/i.test(message);
  if (permanent) return { retryable: false, attempts, retryAfter: null, lastError: message };

  const floodWait = message.match(/(?:FLOOD_WAIT_|subiri sekunde\s+)(\d+)/i);
  const exponentialMs = Math.min(10 * 60 * 1000, 10 * 1000 * (2 ** Math.max(0, attempts - 1)));
  const requestedWaitMs = floodWait ? Math.max(0, Number(floodWait[1]) * 1000) : 0;
  // Add bounded jitter so multiple queued channels do not retry at the same instant.
  const jitterMs = Math.floor(Math.random() * Math.min(8000, Math.max(1000, exponentialMs * 0.2)));
  const retryAfter = new Date(Date.now() + Math.min(30 * 60 * 1000, Math.max(exponentialMs + jitterMs, requestedWaitMs + 5000))).toISOString();
  return {
    retryable: attempts <= MAX_IMPORT_RETRIES,
    attempts,
    retryAfter: attempts <= MAX_IMPORT_RETRIES ? retryAfter : null,
    lastError: "[ETUZA_RETRY:" + attempts + "/" + MAX_IMPORT_RETRIES + "] " + message,
  };
}

function detectMoviePart(value) {
  const text = String(value || "");
  const match = text.match(/\b(?:part|pt\.?|disc|disk|cd|volume|vol\.?)\s*[-_. ]*([1-9]\d?|i{1,3}|iv)\b/i)
    || text.match(/\b([1-9])\s*(?:of|\/)\s*[1-9]\b/i);
  if (!match) return null;
  const raw = String(match[1] || "");
  const roman = { i: 1, ii: 2, iii: 3, iv: 4 };
  const number = roman[raw.toLowerCase()] || Number(raw);
  return Number.isInteger(number) && number > 0 && number <= 99 ? number : null;
}

function baseMovieTitle(value) {
  return String(value || "")
    .replace(/\s*[-:|]?\s*(?:part|pt\.?|disc|disk|cd|volume|vol\.?)\s*[-_. ]*(?:[1-9]\d?|i{1,3}|iv)\b/ig, " ")
    .replace(/\s*[-:|]?\s*[1-9]\s*(?:of|\/)\s*[1-9]\b/ig, " ")
    .replace(/\s+/g, " ").trim();
}

function titleFrom(message, fileName) {
  const caption = String(message.message || message.text || "").trim();
  const firstLine = caption.split(/\r?\n/).map(s => s.trim()).find(Boolean);
  const fromFile = String(fileName || "").replace(/\.[^.]+$/, "").replace(/[_-]+/g, " ").trim();
  return String(firstLine || fromFile || ("Telegram movie " + message.id)).replace(/^[@#]+/, "").slice(0, 160);
}

function normalizeMovieCaption(value) {
  return String(value || "")
    .split(/\r?\n/).map(line => line.trim()).find(Boolean)
    ?.normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/@[a-z0-9_]{3,}/gi, " ")
    .replace(/#[\p{L}\p{N}_]+/gu, " ")
    .replace(/\b(?:480p|720p|1080p|2160p|4k|hdrip|brrip|bluray|blu-ray|web[- ]?dl|webrip|x264|x265|hevc|hdtv|full\s*hd|download|watch\s*online|free\s*download)\b/gi, " ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim() || "";
}

function posterMatchesVideo(posterMessage, videoMessage) {
  if (!posterMessage || !videoMessage) return false;
  const posterCaption = normalizeMovieCaption(posterMessage.message || posterMessage.text);
  const videoCaption = normalizeMovieCaption(videoMessage.message || videoMessage.text);
  if (!posterCaption || !videoCaption) return false;
  const posterYear = posterCaption.match(/\b(?:18|19|20|21)\d{2}\b/)?.[0] || "";
  const videoYear = videoCaption.match(/\b(?:18|19|20|21)\d{2}\b/)?.[0] || "";
  if (posterYear && videoYear && posterYear !== videoYear) return false;
  if (posterCaption === videoCaption) return true;
  const stopWords = new Set(["the", "and", "la", "el", "los", "las", "de", "del", "un", "una", "a", "an"]);
  const posterWords = new Set(posterCaption.split(" ").filter(word => word.length > 1 && !stopWords.has(word)));
  const videoWords = new Set(videoCaption.split(" ").filter(word => word.length > 1 && !stopWords.has(word)));
  if (!posterWords.size || !videoWords.size) return false;
  let overlap = 0;
  for (const word of posterWords) if (videoWords.has(word)) overlap++;
  return overlap / Math.min(posterWords.size, videoWords.size) >= 0.9;
}

function cleanTelegramMovieTitle(value) {
  const firstLine = String(value || "").split(/\r?\n/).map(line => line.trim()).find(Boolean) || "";
  return firstLine
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/@[a-z0-9_]{3,}/gi, " ")
    .replace(/#[\p{L}\p{N}_]+/gu, " ")
    .replace(/\b(?:480p|720p|1080p|2160p|4k|hdrip|brrip|bluray|blu-ray|web[- ]?dl|webrip|x264|x265|hevc|hdtv|full\s*hd|download|watch\s*online|free\s*download)\b/gi, " ")
    .replace(/[🎬🍿📽️🔥⭐️💯]/gu, " ")
    .replace(/[|•]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[\s:;,.!_-]+|[\s:;,.!_-]+$/g, "")
    .slice(0, 150);
}

function coverSearchTitles(value) {
  const cleaned = cleanTelegramMovieTitle(value);
  const base = baseMovieTitle(cleaned);
  const segments = base.split(/\s+[-–—:|]\s+/).map(part => part.trim()).filter(Boolean);
  const alternate = segments.length > 1 ? segments[segments.length - 1] : "";
  return Array.from(new Set([base, alternate].filter(title => title.length >= 2))).slice(0, 2);
}

function officialMovieTitle(cover, originalTitle) {
  if (!cover?.title || Number(cover.score || 0) < 0.82) return "";
  const yearMatch = String(cover.releaseDate || originalTitle || "").match(/(?:18|19|20|21)\d{2}/);
  const year = yearMatch?.[0] || "";
  const name = String(cover.title).replace(/\s*\((?:18|19|20|21)\d{2}\)\s*$/, "").trim();
  if (!name) return "";
  const part = detectMoviePart(originalTitle);
  return (year ? name + " (" + year + ")" : name) + (part ? " - Part " + part : "");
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
      "TITLE RULE: Return the official English/international movie title. Preserve a clearly identified installment marker as - Part 1, - Part 2, etc. only when the caption or filename explicitly identifies it. Never invent a part number. Remove channel names, adverts, emojis, hashtags, quality/resolution, codec and file extension. Return release year separately as year. Keep parts of one film series under the same base title and use consistent poster artwork where appropriate.",
      "YEAR RULE: Find the original release year from reliable evidence. Never guess or invent a year. If uncertain, use null and set needs_review=true.",
      "IMDb RULE: Return the official IMDb title ID in imdb_id only when you can identify it reliably (format tt followed by 7–9 digits); otherwise return null. This ID enables the final Cinemeta poster fallback.",
      "DESCRIPTION RULE: Translate the useful movie synopsis/details from the Telegram caption into a short, clear English description. Remove channel promotions, download instructions, links, hashtags, emojis, advertisements and unrelated text. If the caption has no reliable movie description, return an empty string. Do not put the year or technical metadata in description.",
      "Use Telegram caption and filename as evidence. Prefer the official English release title. Detect Part 1/2/3, Part I/II/III, CD1/CD2 or Disc 1/2 only when clearly present. Preserve installment order in the title and do not merge unrelated films with similar names.",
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
        const originalPart = detectMoviePart(movie.aiCaption + " " + movie.fileName + " " + movie.title);
        const aiPart = detectMoviePart(item.title);
        const part = originalPart || aiPart;
        const baseName = cleanName.replace(/\s*[-:|]?\s*(?:part|pt\.?|disc|disk|cd|volume|vol\.?)\s*[-_. ]*(?:[1-9]\d?|i{1,3}|iv)\b/ig, "").trim();
        movie.partNumber = part;
        movie.title = (validYear ? baseName + " (" + year + ")" : baseName) + (part ? " - Part " + part : "");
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

      let cursor = Number(job.cursor_message_id) || 0;
      let scanned = 0, recognized = 0, imported = 0, duplicates = 0, failed = 0, aiProcessed = 0;
      // After consecutive transient failures, shrink the next retry batch automatically.
      const previousAttempts = retryAttemptsFromJob(job);
      const adaptiveBatchLimit = Math.max(1, MAX_IMPORT_BATCH_SIZE - previousAttempts);
      let finished = false;
      let lastError = null;
      try {
        for (let batch = 0; batch < 2; batch++) {
          const batchReq = {
            method: "POST",
            headers: {
              authorization: "Bearer " + secret,
              "x-hub-job-user-id": job.created_by,
            },
            body: {
              channelUrl: job.channel_url,
              category: job.category,
              limit: adaptiveBatchLimit,
              offsetId: cursor,
            },
          };
          const batchRes = {
            statusCode: 200,
            body: null,
            setHeader() { return this; },
            status(code) { this.statusCode = code; return this; },
            json(body) { this.body = body; return this; },
          };
          // Invoke the batch handler in-process; avoid Vercel self-HTTP loops.
          await handler(batchReq, batchRes);
          const payload = batchRes.body || {};
          if (batchRes.statusCode >= 400 || !payload.ok) {
            throw new Error(String(payload.error || "Telegram batch handler failed").slice(0, 400));
          }
          scanned += Number(payload.scanned) || 0;
          recognized += Number(payload.videosFound) || 0;
          imported += Number(payload.imported) || 0;
          duplicates += Number(payload.duplicates) || 0;
          failed += Number(payload.failed) || 0;
          aiProcessed += Number(payload.aiProcessed) || 0;
          if ((Number(payload.failed) || 0) > 0) {
            // Keep the cursor unchanged for this page; unique constraints make replay safe,
            // allowing transient database insert failures to be retried on the next worker tick.
            throw new Error("Some Telegram posts could not be saved; page will be replayed safely.");
          }
          const next = Number(payload.nextOffsetId) || 0;
          finished = !payload.hasMore || !next || next === cursor;
          if (next) cursor = next;
          processed++;

          // Save the cursor and counters after each page so timeouts can resume.
          const checkpointAt = new Date().toISOString();
          const { error: checkpointError } = await db.from("hub_import_jobs").update({
            cursor_message_id: cursor,
            scanned_count: Number(job.scanned_count || 0) + scanned,
            recognized_count: Number(job.recognized_count || 0) + recognized,
            imported_count: Number(job.imported_count || 0) + imported,
            duplicate_count: Number(job.duplicate_count || 0) + duplicates,
            failed_count: Number(job.failed_count || 0) + failed,
            ai_processed_count: Number(job.ai_processed_count || 0) + aiProcessed,
            heartbeat_at: checkpointAt,
            lease_expires_at: new Date(Date.now() + 90000).toISOString(),
            updated_at: checkpointAt,
          }).eq("id", job.id);
          if (checkpointError) throw checkpointError;
          if (finished) break;
        }
      } catch (error) {
        lastError = String(error?.message || "Worker batch failed").slice(0, 500);
      }

      const retry = lastError ? importRetryPlan(job, lastError) : null;
      const terminalFailure = Boolean(lastError && (!retry?.retryable || retry.attempts > MAX_IMPORT_RETRIES));
      const checkpointAt = new Date().toISOString();
      const update = {
        cursor_message_id: cursor,
        scanned_count: Number(job.scanned_count || 0) + scanned,
        recognized_count: Number(job.recognized_count || 0) + recognized,
        imported_count: Number(job.imported_count || 0) + imported,
        duplicate_count: Number(job.duplicate_count || 0) + duplicates,
        failed_count: Number(job.failed_count || 0) + failed,
        ai_processed_count: Number(job.ai_processed_count || 0) + aiProcessed,
        status: terminalFailure ? "failed" : lastError ? "queued" : finished ? "completed" : "queued",
        last_error: lastError ? retry.lastError : null,
        retry_after: lastError && !terminalFailure ? retry.retryAfter : null,
        lease_expires_at: null,
        heartbeat_at: checkpointAt,
        completed_at: !lastError && finished ? checkpointAt : null,
        updated_at: checkpointAt,
      };
      const { error: updateError } = await db.from("hub_import_jobs").update(update).eq("id", job.id);
      if (updateError) throw updateError;
      outcomes.push({
        id: job.id,
        status: update.status,
        scanned,
        imported,
        duplicates,
        failed,
        finished,
        error: lastError,
        retryAfter: update.retry_after,
        retryAttempts: retry?.attempts || 0,
        adaptiveBatchLimit,
      });
      if (lastError) {
        console.error("[hub-import-worker] batch_error", JSON.stringify({
          jobId: job.id,
          channel: job.channel_username,
          status: update.status,
          retryAttempts: retry?.attempts || 0,
          adaptiveBatchLimit,
          retryAfter: update.retry_after,
          message: String(lastError).slice(0, 420),
        }));
      }
      // Supabase pg_cron starts the next batch on its next scheduled tick.
    }
    return reply(res, 200, { ok: true, claimed, batchesProcessed: processed, outcomes });
  } catch (error) {
    return reply(res, 500, { error: String(error?.message || "Worker failed").slice(0, 500) });
  }
}

function launchQueueWorker(req, res) {
  const cronAuth = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || "");
  const workerSecret = process.env.HUB_IMPORT_WORKER_SECRET || process.env.CRON_SECRET;
  if (!workerSecret || !cronAuth || cronAuth[1] !== workerSecret || req.headers["x-hub-job-user-id"]) {
    return reply(res, 401, { error: "Unauthorized" });
  }

  // Return immediately to the caller. The batch runs under this invocation's
  // waitUntil lifecycle; the next batch is queued after the current cursor is saved.
  const backgroundResponse = {
    statusCode: 200,
    body: null,
    setHeader() { return this; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
  const task = runBackgroundWorker(req, backgroundResponse).then(() => {
    if (backgroundResponse.statusCode >= 400) {
      console.error("[hub-import-worker] batch_failed", backgroundResponse.statusCode,
        JSON.stringify(backgroundResponse.body || {}).slice(0, 700));
    }
  }).catch(error => {
    console.error("[hub-import-worker] batch_crashed", String(error?.message || error).slice(0, 700));
  });
  waitUntil(task);
  return reply(res, 202, { ok: true, scheduled: true, message: "Worker batch imepangwa." });
}

export default async function handler(req, res) {
  const cronAuth = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || "");
  const workerSecret = process.env.HUB_IMPORT_WORKER_SECRET || process.env.CRON_SECRET;
  if (req.method === "GET" || (req.method === "POST" && cronAuth && workerSecret && cronAuth[1] === workerSecret && !req.headers["x-hub-job-user-id"])) return launchQueueWorker(req, res);
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return reply(res, 405, { error: "Method not allowed" });
  }
  const auth = await getAdminClient(req);
  if (auth.error) return reply(res, auth.status, { error: auth.error });

  const body = req.body && typeof req.body === "object" ? req.body : {};
  if (body.action === "start_queue_worker") {
    const secret = process.env.HUB_IMPORT_WORKER_SECRET || process.env.CRON_SECRET;
    if (!secret) return reply(res, 503, { error: "Worker secret haijawekwa kwa server environment hii." });
    const workerReq = {
      ...req,
      headers: { ...req.headers, authorization: "Bearer " + secret },
    };
    return launchQueueWorker(workerReq, res);
  }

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
    // Fetch one extra older post as context so a poster and its following movie
    // can still be paired when they fall on opposite sides of an import batch.
    const messages = await client.getMessages(entity, { limit: limit + 1, ...(offsetId ? { offsetId } : {}) });
    const pageMessages = (messages || []).slice(0, limit);
    const orderedPage = [...pageMessages].sort((a, b) => Number(a.id) - Number(b.id));
    const olderContext = (messages || []).length > limit ? messages[limit] : null;
    const videos = [];
    let lastMessageId = orderedPage.length ? orderedPage[0].id : offsetId;
    let pendingPoster = category === "movie" && isPosterImage(olderContext) ? olderContext : null;

    // Telegram returns channel history newest-first. Walk oldest-to-newest so a
    // standalone poster post is associated only with the immediately following movie.
    for (const message of orderedPage) {
      if (!message || !message.id) continue;
      const video = classifyVideo(message, category);
      if (video) {
        const caption = String(message.message || message.text || "").trim().slice(0, 4000);
        const matchedPoster = posterMatchesVideo(pendingPoster, message) ? pendingPoster : null;
        const posterCaption = String(matchedPoster?.message || matchedPoster?.text || "").trim().slice(0, 1200);
        const derivedTitle = titleFrom(message, video.fileName);
        const posterTitle = posterCaption.split(/\r?\n/).map(line => line.trim()).find(Boolean) || "";
        const titleIsGeneric = /^(?:Telegram movie \d+|video|movie|file)(?:[ _-]?\d+)?$/i.test(derivedTitle);
        const title = posterTitle && titleIsGeneric ? posterTitle.slice(0, 160) : derivedTitle;
        videos.push({
          id: message.id,
          title: cleanTelegramMovieTitle(title) || title,
          description: "",
          aiCaption: [posterCaption, caption].filter(Boolean).join("\n"),
          posterCaption,
          posterMessage: matchedPoster,
          mimeType: video.mimeType,
          fileName: video.fileName,
          sourceUrl: channel.url + "/" + message.id,
        });
        pendingPoster = null;
      } else if (category === "movie" && isPosterImage(message)) {
        pendingPoster = message;
      } else {
        // Do not let a poster accidentally attach across another unrelated post.
        pendingPoster = null;
      }
    }

    const ai = category === "movie" ? await enrichWithEtuzaAI(auth.client, auth.user, videos, category) : { used: false, processed: 0, error: null };
    for (const movie of videos) movie.category = movie.category || category;
    let coverCursor = 0;
    const coverWorkers = Array.from({ length: Math.min(3, videos.length) }, async () => {
      while (coverCursor < videos.length) {
        const index = coverCursor++;
        try {
          if (category === "movie") {
            let telegramPosterUrl = null;
            if (videos[index].posterMessage) {
              try {
                telegramPosterUrl = await saveTelegramPoster(client, auth.client, videos[index].posterMessage, channel.username);
              } catch {
                telegramPosterUrl = null;
              }
            }
            let metadata = null;
            for (const titleQuery of coverSearchTitles(videos[index].title)) {
              try {
                metadata = await findCover(titleQuery, videos[index].category, videos[index].imdbId);
                if (metadata?.posterUrl) break;
              } catch { /* Try the alternate/international title next. */ }
            }
            const officialTitle = officialMovieTitle(metadata, videos[index].title);
            if (officialTitle) videos[index].title = officialTitle;
            videos[index].coverUrl = manualCoverUrl || telegramPosterUrl || metadata?.posterUrl || null;
            videos[index].coverSource = manualCoverUrl ? "Manual" : telegramPosterUrl ? "Telegram channel poster" : metadata?.source || null;
            if (!videos[index].description && metadata?.overview) videos[index].description = metadata.overview.slice(0, 1200);
          } else videos[index].coverUrl = manualCoverUrl || null;
        } catch { videos[index].coverUrl = manualCoverUrl || null; }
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
        results.push({ title: movie.title, status: "imported", coverFound: Boolean(movie.coverUrl), coverSource: movie.coverSource || null, posterLinked: Boolean(movie.posterMessage), aiStatus: movie.aiStatus || "original", aiConfidence: movie.aiConfidence ?? null });
      }
    }

    const hasMore = (messages || []).length > limit;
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