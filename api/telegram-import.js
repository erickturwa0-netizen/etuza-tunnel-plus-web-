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

function parseTelegramPost(value) {
  let url;
  try { url = new URL(String(value || "").trim()); } catch { return null; }
  if (!["https:", "http:"].includes(url.protocol)) return null;
  if (!["t.me", "www.t.me", "telegram.me", "www.telegram.me"].includes(url.hostname.toLowerCase())) return null;
  const segments = url.pathname.split("/").filter(Boolean).map(s => {
    try { return decodeURIComponent(s); } catch { return s; }
  });
  // The /c/<id>/<message> form is a private-channel link, not a public embed.
  if (segments[0] === "c") return null;
  if (segments.length < 2 || !/^\d+$/.test(segments[segments.length - 1])) return null;
  const channel = segments[segments.length - 2];
  if (!/^[a-zA-Z0-9_]+$/.test(channel)) return null;
  const messageId = segments[segments.length - 1];
  return {
    url: "https://t.me/" + channel + "/" + messageId,
    widgetPost: channel + "/" + messageId,
  };
}

function classifyMessage(message) {
  const media = message?.media;
  const mediaClass = media?.className || "";
  const document = media?.document || null;
  const attrs = Array.isArray(document?.attributes) ? document.attributes : [];
  const isPhoto = mediaClass === "MessageMediaPhoto";
  const isVideo = Boolean(media?.video) || attrs.some(item => item?.className === "DocumentAttributeVideo");
  const mimeType = String(document?.mimeType || (isPhoto ? "image/jpeg" : isVideo ? "video/mp4" : "")).toLowerCase();
  const fileAttr = attrs.find(item => item?.className === "DocumentAttributeFilename");
  const fileName = String(fileAttr?.fileName || "").slice(0, 150) || null;

  if (isPhoto || mimeType.startsWith("image/")) return { type: "image", mimeType: mimeType || "image/jpeg", fileName };
  if (isVideo || mimeType.startsWith("video/")) return { type: "movie", mimeType: mimeType || "video/mp4", fileName };
  if (mediaClass === "MessageMediaDocument") return { type: "file", mimeType: mimeType || "application/octet-stream", fileName };
  return null;
}

async function fetchTelegramCoverImage(parsed) {
  const embedUrl = "https://t.me/" + parsed.widgetPost + "?embed=1&mode=tme";
  const page = await fetch(embedUrl, {
    headers: { "User-Agent": "Mozilla/5.0 (compatible; ETUZA-HUB/1.0)", "Accept": "text/html" },
    redirect: "follow",
  });
  if (!page.ok) throw new Error("Telegram cover post haijafunguka. Hakikisha ni public post yenye picha.");
  const html = await page.text();
  const tags = html.match(/<meta\b[^>]*>/gi) || [];
  let imageUrl = "";
  for (const tag of tags) {
    if (!/(?:property|name)=["'](?:og:image|twitter:image)["']/i.test(tag)) continue;
    imageUrl = tag.match(/content=["']([^"']+)["']/i)?.[1] || "";
    if (imageUrl) break;
  }
  if (!imageUrl) throw new Error("Telegram post hii haina picha ya cover inayoweza kuchukuliwa.");
  let image;
  try { image = new URL(imageUrl, "https://t.me"); } catch { throw new Error("Telegram imerudisha image URL isiyo sahihi."); }
  const allowedHost = /(^|\.)(telesco\.pe|telegram\.org|telegram-cdn\.org|cdn-telegram\.org)$/i;
  if (image.protocol !== "https:" || !allowedHost.test(image.hostname)) throw new Error("Chanzo cha picha ya Telegram hakijathibitishwa.");
  const response = await fetch(image.toString(), { redirect: "follow" });
  if (!response.ok) throw new Error("Imeshindikana kupakua cover kutoka Telegram.");
  let finalUrl;
  try { finalUrl = new URL(response.url); } catch { throw new Error("Image URL ya Telegram si sahihi."); }
  if (finalUrl.protocol !== "https:" || !allowedHost.test(finalUrl.hostname)) throw new Error("Telegram image redirect haijaruhusiwa.");
  const contentType = String(response.headers.get("content-type") || "").split(";")[0].toLowerCase();
  if (!contentType.startsWith("image/")) throw new Error("Telegram post haikurudisha picha.");
  const declaredSize = Number(response.headers.get("content-length") || 0);
  if (declaredSize > 8 * 1024 * 1024) throw new Error("Cover imezidi ukubwa wa 8 MB.");
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!bytes.length || bytes.length > 8 * 1024 * 1024) throw new Error("Cover haipo au imezidi ukubwa wa 8 MB.");
  return { bytes, contentType };
}

function safeTelegramError(error, stage) {
  const value = String(error?.errorMessage || error?.code || error?.message || "");
  if (/FLOOD_WAIT_(\d+)/i.test(value)) {
    const seconds = value.match(/FLOOD_WAIT_(\d+)/i)?.[1] || "baadhi";
    return "Telegram imeweka kikomo cha maombi. Subiri sekunde " + seconds + " kisha ujaribu tena.";
  }
  if (/AUTH_KEY_UNREGISTERED|SESSION_REVOKED|AUTH_KEY_DUPLICATED/i.test(value)) {
    return "Telegram session imeisha au imezuiwa. Unganisha tena akaunti ya Telegram kwenye Admin Panel.";
  }
  if (/CHANNEL_PRIVATE|CHAT_FORBIDDEN|CHANNEL_INVALID|MESSAGE_ID_INVALID|MSG_ID_INVALID|PEER_ID_INVALID|USERNAME_NOT_OCCUPIED|CHAT_ADMIN_REQUIRED/i.test(value)) {
    return "Akaunti ya Telegram haiwezi kuona post hii. Hakikisha post ni public na akaunti imejiunga ikiwa channel inahitaji ruhusa.";
  }
  if (/ECONNRESET|ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|SOCKET|TIMEOUT|NETWORK/i.test(value)) {
    return "Muunganisho wa Telegram umekatika. Kagua internet au MTProxy kisha ujaribu tena.";
  }
  if (stage === "telegram_connect" || stage === "proxy_transport") {
    return "Imeshindikana kuunganisha Telegram. Kagua MTProxy na mipangilio ya Telegram kisha ujaribu tena.";
  }
  if (stage === "telegram_read_post") {
    return "Telegram imeunganishwa lakini imeshindwa kusoma post. Hakikisha post ipo na akaunti inaweza kuiona.";
  }
  if (stage === "cover_fetch") {
    return "Post imesomwa lakini cover ya Telegram haikuchukuliwa. Jaribu bila kuweka cover post tofauti.";
  }
  if (stage === "save_content") {
    return "Post imesomwa lakini imeshindikana kuihifadhi ETUZA HUB. Kagua ruhusa za database.";
  }
  return "Import imeshindwa kwenye hatua ya " + String(stage || "unknown") + ". Angalia Logs za server kwa chanzo.";
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return reply(res, 405, { error: "Method not allowed" });
  }

  const auth = await getAdminClient(req);
  if (auth.error) return reply(res, auth.status, { error: auth.error });

  const body = req.body && typeof req.body === "object" ? req.body : {};
  const parsed = parseTelegramPost(body.link);
  if (!parsed) return reply(res, 400, { error: "Weka public Telegram post link, mfano https://t.me/channel/123." });
  const titleOverride = String(body.title || "").trim().slice(0, 160);
  let coverUrl = typeof body.coverUrl === "string" && /^https:\/\/[^ ]+/i.test(body.coverUrl)
    ? body.coverUrl.slice(0, 2048) : null;
  const coverPost = body.coverPostLink ? parseTelegramPost(body.coverPostLink) : null;
  if (body.coverPostLink && !coverPost) return reply(res, 400, { error: "Weka public Telegram cover post link sahihi, mfano https://t.me/channel/456." });
  const requestedCategory = ["movie", "tv_series", "anime"].includes(String(body.category || ""))
    ? String(body.category) : "movie";

  let client;
  let stage = "duplicate_check";
  try {
    const { data: existing, error: existingError } = await auth.client.from("hub_content")
      .select("id,title").eq("telegram_source_url", parsed.url).maybeSingle();
    if (existingError) return reply(res, 503, { error: "Imeshindikana kuangalia post iliyopo." });
    if (existing) return reply(res, 409, { error: "Post hii tayari ipo kwenye ETUZA HUB: " + existing.title, contentId: existing.id });

    stage = "telegram_settings";
    const { data: settings, error: settingsError } = await auth.client.from("hub_telegram_settings")
      .select("api_id_enc,api_hash_enc,session_enc,status,proxy_enabled,proxy_host,proxy_port,proxy_secret_enc").eq("id", 1).maybeSingle();
    if (settingsError || !settings || settings.status !== "connected" || !settings.session_enc) {
      return reply(res, 409, { error: "Unganisha akaunti ya Telegram kwenye Admin Panel kwanza." });
    }

    stage = "telegram_credentials";
    const apiId = Number(decrypt(settings.api_id_enc));
    const apiHash = decrypt(settings.api_hash_enc);
    const session = decrypt(settings.session_enc);
    if (!Number.isSafeInteger(apiId) || apiId <= 0 || !/^[a-f0-9]{32}$/i.test(apiHash)) {
      return reply(res, 503, { error: "Telegram API credentials si sahihi. Hifadhi tena API ID/HASH." });
    }

    stage = "proxy_transport";
    const transport = telegramProxyTransport(settings);
    client = new TelegramClient(new StringSession(session), apiId, apiHash, {
      connectionRetries: 2,
      ...(transport ? { transport } : {}),
    });
    stage = "telegram_connect";
    await client.connect();
    stage = "telegram_authorization";
    if (!await client.checkAuthorization()) {
      return reply(res, 409, { error: "Telegram session imeisha. Unganisha tena akaunti." });
    }

    // Metadata-only lookup. No media bytes are downloaded or uploaded to Supabase.
    stage = "telegram_read_post";
    const message = await client.getMessageByLink(parsed.url);
    if (!message) return reply(res, 404, { error: "Telegram post haijapatikana." });
    stage = "classify_media";
    const details = classifyMessage(message);
    if (!details) {
      return reply(res, 422, { error: "Post hii haina picha, video au document inayotambulika." });
    }

    const caption = String(message.message || message.text || "").trim().slice(0, 4000);
    const fallbackTitle = details.fileName ? details.fileName.replace(/\.[^.]+$/, "").replace(/[-_]+/g, " ") : "Telegram post " + message.id;
    const derivedTitle = (caption.split("\n").find(line => line.trim()) || fallbackTitle).slice(0, 160);
    const title = titleOverride || derivedTitle;
    let coverSource = coverUrl ? "Manual upload" : null;
    if (coverPost) {
      stage = "cover_fetch";
      const fetchedCover = await fetchTelegramCoverImage(coverPost);
      const extension = fetchedCover.contentType === "image/png" ? "png" : fetchedCover.contentType === "image/webp" ? "webp" : fetchedCover.contentType === "image/gif" ? "gif" : "jpg";
      const storagePath = "covers/telegram-" + crypto.randomUUID() + "." + extension;
      const { error: storageError } = await auth.client.storage.from("hub-covers").upload(storagePath, fetchedCover.bytes, {
        contentType: fetchedCover.contentType,
        upsert: false,
      });
      if (storageError) throw new Error("Cover ya Telegram haijahifadhiwa: " + storageError.message);
      coverUrl = auth.client.storage.from("hub-covers").getPublicUrl(storagePath).data.publicUrl;
      coverSource = "Telegram post";
    }
    if (!coverUrl && details.type === "movie") {
      stage = "automatic_cover";
      try {
        const automaticCover = await findCover(title, requestedCategory);
        if (automaticCover?.posterUrl) {
          coverUrl = automaticCover.posterUrl;
          coverSource = automaticCover.source;
        }
      } catch { /* A missing external cover must not block Telegram import. */ }
    }
    stage = "save_content";
    const { data: inserted, error: insertError } = await auth.client.from("hub_content").insert({
      title,
      description: caption,
      content_type: details.type,
      content_category: details.type === "movie" ? requestedCategory : details.type,
      cover_url: coverUrl,
      media_url: null,
      download_url: null,
      media_path: null,
      mime_type: details.mimeType,
      file_name: details.fileName,
      telegram_source_url: parsed.url,
      is_published: true,
      created_by: auth.user.id,
    }).select("id").single();

    if (insertError) {
      return reply(res, 409, { error: insertError.code === "23505" ? "Post hii tayari ipo kwenye ETUZA HUB." : "Taarifa za post hazijahifadhiwa." });
    }

    return reply(res, 200, {
      ok: true,
      id: inserted.id,
      title,
      type: details.type,
      mimeType: details.mimeType,
      fileName: details.fileName,
      telegramPostUrl: parsed.url,
      widgetPost: parsed.widgetPost,
      coverUrl,
      coverSource,
      message: "Link na taarifa za post zimehifadhiwa. Video/file yenyewe imebaki Telegram.",
    });
  } catch (error) {
    const errorCode = String(error?.errorMessage || error?.code || error?.name || "UNKNOWN")
      .replace(/[^a-zA-Z0-9_.-]/g, "_").slice(0, 100);
    console.error("[hub-telegram-import]", JSON.stringify({ stage, errorCode }));
    return reply(res, 502, { error: safeTelegramError(error, stage) });
  } finally {
    if (client) {
      try { await client.disconnect(); } catch { /* ignore disconnect errors */ }
    }
  }
}
