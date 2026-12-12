import { createClient } from "@supabase/supabase-js";
import { createDecipheriv, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { TelegramClient } from "teleproto";
import { StringSession } from "teleproto/sessions";
import { telegramProxyTransport, telegramProxyFingerprint } from "../lib/telegram-proxy.js";

const MAX_MEDIA_SIZE_BYTES = 5 * 1024 * 1024 * 1024;

export const config = { maxDuration: 60 };

function mimeFromFileName(fileName) {
  const extension = String(fileName || "").split(".").pop().toLowerCase();
  const types = {
    mp4: "video/mp4", m4v: "video/x-m4v", mov: "video/quicktime",
    mkv: "video/x-matroska", webm: "video/webm", avi: "video/x-msvideo",
    flv: "video/x-flv", ts: "video/mp2t", mpeg: "video/mpeg",
    mpg: "video/mpeg", m4p: "video/mp4", "3gp": "video/3gpp",
    ogv: "video/ogg", wmv: "video/x-ms-wmv", m3u8: "application/vnd.apple.mpegurl",
    mpd: "application/dash+xml"
  };
  return types[extension] || "";
}

 
// Vercel may invoke this handler repeatedly in the same warm instance.
// Reuse one MTProto connection instead of reconnecting for every HTTP Range
// request made by Android's video player. This avoids a connection storm when
// several viewers seek or buffer at the same time.
let sharedTelegramClient = null;
let sharedTelegramClientKey = null;
let sharedTelegramConnectPromise = null;

async function getSharedTelegramClient(session, apiId, apiHash, settings) {
  const proxyKey = telegramProxyFingerprint(settings);
  const clientKey = createHmac("sha256", process.env.TELEGRAM_SECRET_ENCRYPTION_KEY || "etuza")
    .update(session + "|" + apiId + "|" + apiHash + "|" + proxyKey)
    .digest("hex");
  if (sharedTelegramClient && sharedTelegramClientKey === clientKey) {
    if (sharedTelegramConnectPromise) await sharedTelegramConnectPromise;
    return sharedTelegramClient;
  }

  // If the admin replaced the Telegram session, finish any in-flight setup
  // before replacing the cached client.
  if (sharedTelegramConnectPromise) {
    try { await sharedTelegramConnectPromise; } catch { /* replace failed client below */ }
  }
  if (sharedTelegramClient) {
    const previous = sharedTelegramClient;
    sharedTelegramClient = null;
    sharedTelegramClientKey = null;
    try { await previous.disconnect(); } catch { /* ignore stale connection cleanup */ }
  }

  const transport = telegramProxyTransport(settings);
  const client = new TelegramClient(new StringSession(session), apiId, apiHash, {
    connectionRetries: 3,
    ...(transport ? { transport } : {}),
  });
  sharedTelegramClient = client;
  sharedTelegramClientKey = clientKey;
  const connecting = client.connect();
  sharedTelegramConnectPromise = connecting;
  try {
    await connecting;
    return client;
  } catch (error) {
    if (sharedTelegramClient === client) {
      sharedTelegramClient = null;
      sharedTelegramClientKey = null;
    }
    try { await client.disconnect(); } catch { /* ignore failed connection cleanup */ }
    throw error;
  } finally {
    if (sharedTelegramConnectPromise === connecting) sharedTelegramConnectPromise = null;
  }
}

function decrypt(value) {
  const [version, iv, data, tag] = String(value || "").split(".");
  if (version !== "v1" || !iv || !data || !tag) throw new Error("Invalid encrypted Telegram setting");
  const key = Buffer.from(process.env.TELEGRAM_SECRET_ENCRYPTION_KEY || "", "base64");
  if (key.length !== 32) throw new Error("Telegram encryption is not configured");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(data, "base64url")), decipher.final()]).toString("utf8");
}

function signatureFor(contentId, deviceId, exp) {
  const secret = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
  if (!secret) throw new Error("Hub service is not configured");
  return createHmac("sha256", secret).update(contentId + "|" + deviceId + "|" + exp).digest("base64url");
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a || ""));
  const right = Buffer.from(String(b || ""));
  return left.length === right.length && timingSafeEqual(left, right);
}

function fail(res, status, message) {
  res.setHeader("Cache-Control", "no-store, private");
  res.setHeader("X-Content-Type-Options", "nosniff");
  return res.status(status).json({ error: message });
}

export default async function handler(req, res) {
  const requestId = randomUUID();
  const startedAt = Date.now();
  let stage = "request_validation";
  const log = (event, details = {}) => console.info("[hub-stream-diagnostic]", {
    event, requestId, stage, elapsedMs: Date.now() - startedAt, ...details,
  });
  const respondFail = (status, message) => {
    log("response_error", { status });
    return fail(res, status, message);
  };
  res.setHeader("X-Request-Id", requestId);
  log("request_start", { method: req.method, hasRange: Boolean(req.headers.range) });

  if (req.method !== "GET" && req.method !== "HEAD") {
    res.setHeader("Allow", "GET, HEAD");
    return respondFail(405, "Method not allowed");
  }

  const { id, device, exp, sig } = req.query || {};
  const contentId = String(id || "");
  const deviceId = String(device || "");
  const expires = Number(exp);
  if (!/^[0-9a-f-]{36}$/i.test(contentId) || deviceId.length < 8 || deviceId.length > 128 ||
      !Number.isSafeInteger(expires) || expires < Math.floor(Date.now() / 1000) ||
      expires > Math.floor(Date.now() / 1000) + 24 * 60 * 60 + 5 * 60) {
    return respondFail(403, "Media link imeisha au si sahihi.");
  }

  try {
    if (!safeEqual(signatureFor(contentId, deviceId, String(expires)), sig)) {
      return respondFail(403, "Media link haijathibitishwa.");
    }
  } catch {
    return respondFail(503, "Hub service haijasanidiwa.");
  }

  const supabaseUrl = process.env.VITE_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceKey) return respondFail(503, "Hub service haijasanidiwa.");

  const admin = createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  let client;
  try {
    stage = "content_lookup";
    const { data: content, error: contentError } = await admin.from("hub_content")
      .select("content_type,mime_type,file_name,telegram_source_url,is_published")
      .eq("id", contentId).maybeSingle();
    if (contentError || !content || !content.is_published || !content.telegram_source_url) {
      return respondFail(404, "Media haipatikani.");
    }

    stage = "access_code_policy_lookup";
    const { data: accessSettings, error: accessSettingsError } = await admin.from("hub_app_settings")
      .select("require_access_code").eq("id", "global").maybeSingle();
    if (accessSettingsError || !accessSettings) {
      return respondFail(503, "Mipangilio ya access haipatikani kwa sasa.");
    }
    if (accessSettings.require_access_code !== false) {
      const { data: activeAccess, error: accessError } = await admin.from("hub_device_access")
        .select("access_code_id")
        .eq("device_id", deviceId)
        .is("revoked_at", null)
        .gt("expires_at", new Date().toISOString());
      if (accessError) return respondFail(503, "Imeshindikana kuthibitisha access ya kifaa.");
      const codeIds = (activeAccess || []).map(row => row.access_code_id).filter(Boolean);
      if (!codeIds.length) return respondFail(403, "Access code inahitajika. Weka code kwenye app.");
      const { data: validCodes, error: validCodesError } = await admin.from("hub_access_codes")
        .select("id").in("id", codeIds).is("revoked_at", null);
      if (validCodesError) return respondFail(503, "Imeshindikana kuthibitisha access code.");
      if (!validCodes?.length) return respondFail(403, "Access code imeisha au imefutwa. Weka code mpya.");
    }

    stage = "telegram_settings_lookup";
    const { data: settings, error: settingsError } = await admin.from("hub_telegram_settings")
      .select("api_id_enc,api_hash_enc,session_enc,status,proxy_enabled,proxy_host,proxy_port,proxy_secret_enc").eq("id", 1).maybeSingle();
    if (settingsError || !settings || settings.status !== "connected" || !settings.session_enc) {
      return respondFail(503, "Akaunti ya Telegram haijaunganishwa.");
    }

    stage = "telegram_credentials_decrypt";
    const apiId = Number(decrypt(settings.api_id_enc));
    const apiHash = decrypt(settings.api_hash_enc);
    const session = decrypt(settings.session_enc);
    if (!Number.isSafeInteger(apiId) || apiId <= 0 || !/^[a-f0-9]{32}$/i.test(apiHash)) {
      return respondFail(503, "Telegram credentials si sahihi.");
    }

    stage = "telegram_connect";
    client = await getSharedTelegramClient(session, apiId, apiHash, settings);
    log("telegram_connected", { transport: settings.proxy_enabled ? "mtproxy" : "direct" });
    stage = "telegram_authorization";
    if (!await client.checkAuthorization()) return respondFail(503, "Telegram session imeisha. Unganisha tena.");
    log("telegram_authorized");
    stage = "telegram_message_lookup";

    const message = await client.getMessageByLink(content.telegram_source_url);
    if (!message || !message.media) return respondFail(404, "Telegram media haipatikani.");
    log("telegram_message_found");

    const mime = String(content.mime_type || "application/octet-stream").toLowerCase();
    const isFile = content.content_type === "file";
    const isMovie = content.content_type === "movie";
    const isImage = content.content_type === "image";
    if (!isFile && !isMovie && !isImage) return respondFail(415, "Aina hii ya media haitumiki.");

    // teleproto iterDownload accepts MessageMediaDocument / MessageMediaPhoto
    // (message.media) or the whole Message. The nested .document/.photo values
    // are raw Telegram Document/Photo objects and are not the expected input.
    const telegramMedia = message.media;
    const document = telegramMedia.document;
    if (!document && !telegramMedia.photo) {
      return respondFail(415, "Telegram post haina video, picha au faili linaloweza kutiririshwa.");
    }
    const size = Number(document?.size || 0);
    const fileName = String(content.file_name || document?.attributes?.find(attribute => attribute?.fileName)?.fileName ||
      (isMovie ? "etuza-video" : isImage ? "etuza-image" : "etuza-download"))
      .replace(/[\\r\\n"]/g, "_").slice(0, 150);
    if (!Number.isSafeInteger(size) || size < 0) {
      return respondFail(502, "Telegram imerudisha ukubwa wa media usio sahihi.");
    }
    if (size > MAX_MEDIA_SIZE_BYTES) {
      return respondFail(413, "Media imezidi kikomo cha ETUZA HUB cha 5 GB.");
    }
    const rawMime = String(document?.mimeType || mime || "").toLowerCase();
    const isGenericMime = !rawMime || rawMime === "application/octet-stream" || rawMime === "binary/octet-stream";
    const detectedMime = isGenericMime ? (mimeFromFileName(fileName) || "application/octet-stream") : rawMime;
    stage = "http_range_validation";
    const rangeHeader = String(req.headers.range || "");
    let rangeStart = 0;
    let rangeEnd = size > 0 ? size - 1 : -1;
    let partial = false;
    if (rangeHeader) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
      if (!match || size <= 0 || (!match[1] && !match[2])) {
        res.setHeader("Content-Range", size > 0 ? "bytes */" + size : "bytes */*");
        return respondFail(416, "Video range haikubaliki.");
      }
      if (!match[1]) {
        const suffix = Number(match[2]);
        if (!Number.isSafeInteger(suffix) || suffix <= 0) {
          res.setHeader("Content-Range", "bytes */" + size);
          return respondFail(416, "Video range si sahihi.");
        }
        rangeStart = Math.max(0, size - suffix);
      } else {
        rangeStart = Number(match[1]);
        if (match[2]) rangeEnd = Math.min(size - 1, Number(match[2]));
      }
      if (!Number.isSafeInteger(rangeStart) || !Number.isSafeInteger(rangeEnd) ||
          rangeStart < 0 || rangeStart >= size || rangeEnd < rangeStart) {
        res.setHeader("Content-Range", "bytes */" + size);
        return respondFail(416, "Video range haipo.");
      }
      partial = true;
    }
    const responseLength = size > 0 ? rangeEnd - rangeStart + 1 : 0;
    res.statusCode = partial ? 206 : 200;
    res.setHeader("Content-Type", detectedMime);
    res.setHeader("Cache-Control", "no-store, private");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Accept-Ranges", size > 0 ? "bytes" : "none");
    if (size > 0) res.setHeader("Content-Length", String(responseLength));
    if (partial) res.setHeader("Content-Range", "bytes " + rangeStart + "-" + rangeEnd + "/" + size);
    res.setHeader("Content-Disposition", (isFile ? "attachment" : "inline") + '; filename="' + fileName + '"');

    if (req.method === "HEAD") return res.end();

    // Ask Telegram for the requested byte offset directly. This avoids the
    // previous full-download-from-zero behavior when Android seeks or retries
    // a Range request. teleproto's limit is measured in bytes (rounded to
    // Telegram's chunk boundary), so trim the final chunk to the HTTP range.
    stage = "telegram_download";
    const requestSize = 512 * 1024;
    const downloadParams = {
      offset: rangeStart,
      requestSize,
      ...(size > 0 ? { limit: responseLength } : {}),
    };
    let position = rangeStart;
    let remaining = size > 0 ? responseLength : Infinity;
    let loggedFirstChunk = false;
    for await (const chunk of client.iterDownload(telegramMedia, downloadParams)) {
      if (res.destroyed || remaining <= 0) break;
      const buffer = Buffer.from(chunk);
      if (!loggedFirstChunk) { loggedFirstChunk = true; log("telegram_first_chunk", { firstChunkBytes: buffer.length }); }
      if (!buffer.length) continue;
      const allowed = size > 0 ? Math.min(buffer.length, remaining) : buffer.length;
      const output = buffer.subarray(0, allowed);
      position += output.length;
      remaining -= output.length;
      if (!res.write(output)) {
        await new Promise(resolve => res.once("drain", resolve));
      }
    }
    if (size > 0 && remaining > 0 && !res.destroyed) {
      log("telegram_range_incomplete", {
        expectedBytes: responseLength,
        sentBytes: responseLength - remaining,
        remaining,
        size,
        rangeStart,
        rangeEnd,
      });
      // Do not silently finish a response whose Content-Length promised more
      // bytes; force the player to retry instead of decoding a truncated file.
      res.destroy(new Error("Telegram stream ended before the requested range was complete"));
      return;
    }
    if (!res.destroyed) {
      log("stream_complete", { sentBytes: size > 0 ? responseLength - remaining : position - rangeStart, expectedBytes: size > 0 ? responseLength : null });
      res.end();
    }
  } catch (error) {
    console.error("[hub-stream-diagnostic]", { event: "request_exception", requestId, stage, elapsedMs: Date.now() - startedAt, errorName: String(error?.name || "Error"), errorMessage: String(error?.message || "Unknown error").slice(0, 240) });
    if (!res.headersSent) return respondFail(502, "Imeshindikana kupokea media kutoka Telegram. Jaribu tena.");
    if (!res.destroyed) res.destroy(error);
  } finally {
    // Keep the shared Telegram connection alive for subsequent Range requests
    // handled by this warm serverless instance. Do not disconnect per response.
  }
}
