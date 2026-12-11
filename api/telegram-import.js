import { randomUUID } from "node:crypto";
import { createDecipheriv } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { TelegramClient } from "teleproto";
import { StringSession } from "teleproto/sessions";

const MAX_IMPORT_BYTES = 45 * 1024 * 1024;

function reply(res, status, body) {
  res.setHeader("Cache-Control", "no-store, private");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("X-Content-Type-Options", "nosniff");
  return res.status(status).json(body);
}

function decrypt(value) {
  const [version, iv, data, tag] = String(value || "").split(".");
  if (version !== "v1" || !iv || !data || !tag) {
    throw new Error("Encrypted Telegram setting is invalid");
  }
  const key = Buffer.from(process.env.TELEGRAM_SECRET_ENCRYPTION_KEY || "", "base64");
  if (key.length !== 32) throw new Error("Telegram encryption is not configured");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([
    decipher.update(Buffer.from(data, "base64url")),
    decipher.final(),
  ]).toString("utf8");
}

async function getAdminClient(req) {
  const authorization = req.headers.authorization || "";
  const match = /^Bearer\s+(.+)$/i.exec(authorization);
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

function normalizeTelegramPostLink(value) {
  let url;
  try { url = new URL(String(value || "").trim()); } catch { return null; }
  const host = url.hostname.toLowerCase();
  if (!["t.me", "www.t.me", "telegram.me", "www.telegram.me"].includes(host)) return null;
  if (!["https:", "http:"].includes(url.protocol)) return null;
  const segments = url.pathname.split("/").filter(Boolean);
  if (segments.length < 2 || !/^\d+$/.test(segments[segments.length - 1])) return null;
  return "https://t.me/" + segments.map(segment => encodeURIComponent(decodeURIComponent(segment))).join("/");
}

function safeFileName(value, fallback) {
  const base = String(value || fallback).replace(/[\\/]/g, "_").replace(/[^a-zA-Z0-9._() -]/g, "_").replace(/\s+/g, " ").trim();
  return (base || fallback).slice(0, 150);
}

function extensionForMime(mimeType) {
  const known = {
    "video/mp4": ".mp4",
    "video/webm": ".webm",
    "image/jpeg": ".jpg",
    "image/png": ".png",
    "image/webp": ".webp",
    "image/gif": ".gif",
    "application/pdf": ".pdf",
    "application/zip": ".zip",
    "application/vnd.android.package-archive": ".apk",
  };
  return known[mimeType] || "";
}

function getMediaDetails(message) {
  const media = message?.media;
  const mediaClass = media?.className || "";
  const document = media?.document || null;
  const attributes = Array.isArray(document?.attributes) ? document.attributes : [];
  const filenameAttribute = attributes.find(item => item?.className === "DocumentAttributeFilename");
  const isPhoto = mediaClass === "MessageMediaPhoto";
  const isVideo = Boolean(media?.video) ||
    attributes.some(item => item?.className === "DocumentAttributeVideo");
  let mimeType = String(document?.mimeType || (isPhoto ? "image/jpeg" : "")).toLowerCase();
  if (!mimeType && isVideo) mimeType = "video/mp4";
  if (!mimeType) mimeType = "application/octet-stream";

  const contentType = isPhoto || mimeType.startsWith("image/") ? "image"
    : isVideo || mimeType.startsWith("video/") ? "movie"
      : "file";
  const fallbackName = (contentType === "movie" ? "telegram-video" : contentType === "image" ? "telegram-image" : "telegram-file") +
    "-" + String(message.id || "post") + extensionForMime(mimeType);
  const fileName = safeFileName(filenameAttribute?.fileName, fallbackName);
  const sizeValue = document?.size;
  let size = 0;
  try { size = Number(typeof sizeValue?.toString === "function" ? sizeValue.toString() : sizeValue || 0); } catch { size = 0; }
  return { media, document, mediaClass, contentType, mimeType, fileName, size };
}

function errorMessage(error) {
  const value = String(error?.errorMessage || error?.message || "");
  if (/FLOOD_WAIT_(\d+)/i.test(value)) {
    const seconds = value.match(/FLOOD_WAIT_(\d+)/i)?.[1] || "baadhi";
    return "Telegram imeweka kikomo cha maombi. Subiri sekunde " + seconds + " kisha ujaribu tena.";
  }
  if (/AUTH_KEY_UNREGISTERED|SESSION_REVOKED|AUTH_KEY_DUPLICATED/i.test(value)) {
    return "Telegram session imeisha au imeondolewa. Unganisha tena Telegram kwenye Admin Panel.";
  }
  if (/CHANNEL_PRIVATE|CHAT_FORBIDDEN|CHANNEL_INVALID|MESSAGE_ID_INVALID/i.test(value)) {
    return "Post haipatikani kwa akaunti hii. Hakikisha akaunti yako ina ruhusa ya kuona channel na link ni sahihi.";
  }
  return "Imeshindikana kuingiza post. Hakikisha link ni ya post yenye picha, video au file, kisha ujaribu tena.";
}

export const config = { maxDuration: 300 };

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return reply(res, 405, { error: "Method not allowed" });
  }

  const auth = await getAdminClient(req);
  if (auth.error) return reply(res, auth.status, { error: auth.error });

  let body = req.body && typeof req.body === "object" ? req.body : {};
  const link = normalizeTelegramPostLink(body.link);
  if (!link) {
    return reply(res, 400, { error: "Weka link halali ya Telegram post, mfano https://t.me/channel/123." });
  }
  const titleOverride = String(body.title || "").trim().slice(0, 160);

  let client;
  let uploadedMediaPath = null;
  let uploadedCoverPath = null;
  try {
    const { data: settings, error: settingsError } = await auth.client
      .from("hub_telegram_settings").select("api_id_enc,api_hash_enc,session_enc,status").eq("id", 1).maybeSingle();
    if (settingsError || !settings || settings.status !== "connected" || !settings.session_enc) {
      return reply(res, 409, { error: "Unganisha Telegram kwenye Admin Panel kwanza." });
    }

    const existing = await auth.client.from("hub_content")
      .select("id,title").eq("telegram_source_url", link).maybeSingle();
    if (existing.error) return reply(res, 503, { error: "Imeshindikana kuhakiki kama post hii tayari imeingizwa." });
    if (existing.data) {
      return reply(res, 409, { error: "Post hii tayari ipo kwenye ETUZA HUB: " + existing.data.title, contentId: existing.data.id });
    }

    const apiId = Number(decrypt(settings.api_id_enc));
    const apiHash = decrypt(settings.api_hash_enc);
    const session = decrypt(settings.session_enc);
    if (!Number.isSafeInteger(apiId) || apiId <= 0 || !/^[a-f0-9]{32}$/i.test(apiHash)) {
      return reply(res, 503, { error: "Telegram API credentials zilizohifadhiwa si sahihi. Hifadhi upya API ID/HASH." });
    }

    client = new TelegramClient(new StringSession(session), apiId, apiHash, { connectionRetries: 2 });
    await client.connect();
    if (!await client.checkAuthorization()) {
      return reply(res, 409, { error: "Telegram session haiwezi kuidhinishwa. Unganisha tena akaunti." });
    }

    const message = await client.getMessageByLink(link);
    if (!message) return reply(res, 404, { error: "Telegram post haijapatikana. Hakikisha link ipo na akaunti ina ruhusa ya kuisoma." });

    const details = getMediaDetails(message);
    if (!details.media || !["MessageMediaPhoto", "MessageMediaDocument"].includes(details.mediaClass)) {
      return reply(res, 422, { error: "Post hii haina picha, video au file inayoweza kuingizwa." });
    }
    if (details.size > MAX_IMPORT_BYTES) {
      return reply(res, 413, { error: "Faili hili ni kubwa kuliko 45 MB. Kwa sasa import salama ya ETUZA HUB inaruhusu hadi 45 MB kwa kila post." });
    }

    const downloaded = await client.downloadMedia(message, {});
    if (!downloaded) return reply(res, 422, { error: "Telegram haikurudisha media ya post hii." });
    const bytes = Buffer.isBuffer(downloaded) ? downloaded : Buffer.from(downloaded);
    if (bytes.length === 0) return reply(res, 422, { error: "Telegram imerudisha media tupu." });
    if (bytes.length > MAX_IMPORT_BYTES) {
      return reply(res, 413, { error: "Faili lililopakuliwa limezidi 45 MB. Halijahifadhiwa kwenye HUB." });
    }

    const mediaName = safeFileName(details.fileName, "telegram-post-" + message.id);
    const mediaPath = "telegram/" + randomUUID() + "-" + mediaName;
    uploadedMediaPath = mediaPath;
    const { error: mediaUploadError } = await auth.client.storage.from("hub-media").upload(mediaPath, bytes, {
      contentType: details.mimeType,
      cacheControl: "31536000",
      upsert: false,
    });
    if (mediaUploadError) {
      uploadedMediaPath = null;
      return reply(res, 413, { error: "Supabase Storage haikukubali faili hili. Angalia file-size limit na nafasi ya Storage." });
    }

    let coverUrl = null;
    if (details.contentType === "image") {
      const coverPath = "telegram-covers/" + randomUUID() + "-" + mediaName;
      uploadedCoverPath = coverPath;
      const { error: coverUploadError } = await auth.client.storage.from("hub-covers").upload(coverPath, bytes, {
        contentType: details.mimeType,
        cacheControl: "31536000",
        upsert: false,
      });
      if (!coverUploadError) {
        coverUrl = auth.client.storage.from("hub-covers").getPublicUrl(coverPath).data.publicUrl;
        uploadedCoverPath = null;
      } else {
        uploadedCoverPath = null;
      }
    }

    const caption = String(message.message || message.text || "").trim();
    const fallbackTitle = mediaName.replace(/\.[^.]+$/, "").replace(/[-_]+/g, " ").trim();
    const derivedTitle = (caption.split("\n").find(line => line.trim()) || fallbackTitle || "Telegram content").slice(0, 160);
    const finalTitle = titleOverride || derivedTitle;
    const { data: inserted, error: insertError } = await auth.client.from("hub_content").insert({
      title: finalTitle,
      description: caption.slice(0, 4000),
      content_type: details.contentType,
      cover_url: coverUrl,
      media_url: null,
      download_url: null,
      media_path: mediaPath,
      mime_type: details.mimeType,
      file_name: mediaName,
      telegram_source_url: link,
      is_published: true,
      created_by: auth.user.id,
    }).select("id").single();

    if (insertError) {
      return reply(409, { error: insertError.code === "23505" ? "Post hii tayari ipo kwenye ETUZA HUB." : "Media imehifadhiwa lakini taarifa za maudhui hazikuweza kuongezwa." });
    }

    uploadedMediaPath = null;
    return reply(res, 200, {
      ok: true,
      id: inserted.id,
      title: finalTitle,
      type: details.contentType,
      mimeType: details.mimeType,
      fileName: mediaName,
      coverUrl,
      message: "Post imeingizwa na kuhifadhiwa kwenye ETUZA HUB.",
    });
  } catch (error) {
    return reply(res, 400, { error: errorMessage(error) });
  } finally {
    if (client) {
      try { await client.disconnect(); } catch { /* ignore session close errors */ }
    }
    if (uploadedMediaPath) {
      try { await auth.client.storage.from("hub-media").remove([uploadedMediaPath]); } catch { /* best-effort cleanup */ }
    }
    if (uploadedCoverPath) {
      try { await auth.client.storage.from("hub-covers").remove([uploadedCoverPath]); } catch { /* best-effort cleanup */ }
    }
  }
}
