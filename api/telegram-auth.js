import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { WebSocketServer } from "ws";
import { createClient } from "@supabase/supabase-js";
import { Api, TelegramClient } from "teleproto";
import { StringSession } from "teleproto/sessions";
import { telegramProxyTransport } from "../lib/telegram-proxy.js";
import { runWhatsAppAccountAction, runWhatsAppLinkedDeviceSession } from "../server/whatsapp-agent/src/live-session.mjs";

function reply(res, status, body) {
  res.setHeader("Cache-Control", "no-store, private");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (typeof res.status === "function" && typeof res.json === "function") {
    return res.status(status).json(body);
  }
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(body));
  return res;
}

function encryptionKey() {
  const key = Buffer.from(process.env.TELEGRAM_SECRET_ENCRYPTION_KEY || "", "base64");
  if (key.length !== 32) throw new Error("Telegram encryption is not configured");
  return key;
}

function encrypt(value) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(String(value), "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64url"), encrypted.toString("base64url"), cipher.getAuthTag().toString("base64url")].join(".");
}

function decrypt(value) {
  const [version, iv, data, tag] = String(value || "").split(".");
  if (version !== "v1" || !iv || !data || !tag) throw new Error("Encrypted Telegram setting is invalid");
  const decipher = createDecipheriv("aes-256-gcm", encryptionKey(), Buffer.from(iv, "base64url"));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([
    decipher.update(Buffer.from(data, "base64url")),
    decipher.final(),
  ]).toString("utf8");
}

function maskPhone(phone) {
  const value = String(phone || "");
  return value.length > 6 ? value.slice(0, 4) + "••••" + value.slice(-3) : "••••";
}

function withTimeout(promise, milliseconds, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(label)), milliseconds);
    }),
  ]).finally(() => clearTimeout(timer));
}

function safeTelegramError(error) {
  const value = String(error?.errorMessage || error?.message || "");
  if (/TELEGRAM_REQUEST_TIMEOUT/i.test(value)) return "Telegram imechelewa kujibu. Angalia internet au MTProxy, kisha jaribu tena.";
  if (/API_ID_INVALID|API_ID_PUBLISHED_FLOOD/i.test(value)) return "Telegram API ID/HASH si sahihi au imezuiwa.";
  if (/PHONE_NUMBER_INVALID/i.test(value)) return "Namba ya simu si sahihi. Tumia muundo wa kimataifa, mfano +2557XXXXXXXX.";
  if (/PHONE_NUMBER_BANNED/i.test(value)) return "Telegram imezuia namba hii kutumia login ya API.";
  if (/PHONE_CODE_INVALID|PHONE_CODE_EMPTY/i.test(value)) return "Code ya Telegram si sahihi. Iangalie kisha ujaribu tena.";
  if (/PHONE_CODE_EXPIRED/i.test(value)) return "Code imeisha muda. Tuma code mpya.";
  if (/PHONE_CODE_HASH_EMPTY|PHONE_CODE_HASH_INVALID/i.test(value)) return "Ombi la code limeisha. Tuma code mpya.";
  if (/PASSWORD_HASH_INVALID/i.test(value)) return "Two-Step Verification password si sahihi.";
  if (/SESSION_PASSWORD_NEEDED/i.test(value)) return "Telegram inahitaji Two-Step Verification password.";
  const flood = value.match(/FLOOD_WAIT_(\d+)/i);
  if (flood) return "Telegram imeweka kikomo cha majaribio. Subiri sekunde " + flood[1] + " kisha ujaribu tena.";
  if (/AUTH_KEY_UNREGISTERED|SESSION_REVOKED|AUTH_KEY_DUPLICATED/i.test(value)) return "Telegram session imeisha au imekatishwa. Unganisha tena.";
  return "Telegram haikukubali ombi hilo. Hakikisha mtandao na credentials ni sahihi, kisha ujaribu tena.";
}

async function getAuthenticatedClient(req) {
  const authorization = req.headers.authorization || "";
  const match = /^Bearer\s+(.+)$/i.exec(authorization);
  if (!match) return { error: "Sign in required", status: 401 };

  const url = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
  const key = process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY;
  if (!url || !key) return { error: "Supabase server configuration is missing", status: 503 };

  const accessToken = match[1];
  const client = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { headers: { Authorization: "Bearer " + accessToken } },
  });
  const { data, error } = await client.auth.getUser(accessToken);
  if (error || !data.user) return { error: "Session is invalid or expired", status: 401 };
  return {
    client,
    user: data.user,
    isAdmin: data.user.app_metadata?.role === "admin",
  };
}

function serviceClient() {
  const url = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("Supabase service configuration is missing");
  return createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
}

async function createAccountStore(auth) {
  // Every ETUZA AI user, including admins, gets a private Telegram session.
  // The shared ETUZA HUB row is used only for app-level API credentials/default proxy.
  const db = serviceClient();
  let { data, error } = await db.from("ai_telegram_linked_accounts")
    .select("*").eq("owner_id", auth.user.id).maybeSingle();
  if (error) throw new Error("Telegram personal account storage is unavailable");
  if (!data) {
    const defaultsResult = await db.from("hub_telegram_settings")
      .select("api_id_enc,api_hash_enc,proxy_enabled,proxy_host,proxy_port,proxy_secret_enc")
      .eq("id", 1).maybeSingle();
    if (defaultsResult.error) throw new Error("Telegram app credentials are unavailable");
    const defaults = defaultsResult.data || {};
    const initial = {
      owner_id: auth.user.id,
      api_id_enc: defaults.api_id_enc || null,
      api_hash_enc: defaults.api_hash_enc || null,
      proxy_enabled: defaults.proxy_enabled === true,
      proxy_host: defaults.proxy_host || null,
      proxy_port: defaults.proxy_port || null,
      proxy_secret_enc: defaults.proxy_secret_enc || null,
      status: defaults.api_id_enc && defaults.api_hash_enc ? "credentials_saved" : "not_configured",
      updated_at: new Date().toISOString(),
    };
    const created = await db.from("ai_telegram_linked_accounts")
      .upsert(initial, { onConflict: "owner_id" }).select("*").single();
    if (created.error || !created.data) throw new Error("Telegram personal account could not be initialized");
    data = created.data;
  }
  return { db, table: "ai_telegram_linked_accounts", key: "owner_id", value: auth.user.id, isAdmin: false };
}

async function readSettings(store) {
  const { data, error } = await store.db.from(store.table)
    .select("*").eq(store.key, store.value).maybeSingle();
  if (error) throw new Error("Telegram settings are unavailable");
  return data;
}

async function updateSettings(store, values) {
  const { error } = await store.db.from(store.table).update({
    ...values,
    updated_at: new Date().toISOString(),
  }).eq(store.key, store.value);
  if (error) throw new Error("Telegram settings could not be saved");
}

function makeClient(apiId, apiHash, session = "", settings = null) {
  const transport = telegramProxyTransport(settings);
  return new TelegramClient(new StringSession(session), apiId, apiHash, {
    connectionRetries: 2,
    ...(transport ? { transport } : {}),
  });
}

async function loadCredentials(row) {
  if (!row?.api_id_enc || !row?.api_hash_enc) throw new Error("Hifadhi API ID na API HASH kwanza.");
  const apiId = Number(decrypt(row.api_id_enc));
  const apiHash = decrypt(row.api_hash_enc);
  if (!Number.isSafeInteger(apiId) || apiId <= 0 || !/^[a-f0-9]{32}$/i.test(apiHash)) {
    throw new Error("API ID au API HASH iliyohifadhiwa si sahihi. Hifadhi credentials upya.");
  }
  return { apiId, apiHash };
}

function dialogIsChannelOrGroup(entity) {
  const kind = String(entity?.className || "");
  return kind === "Channel" || kind === "Chat" || entity?.megagroup === true ||
    entity?.broadcast === true;
}

async function handler(req, res) {
  if (!["GET", "POST"].includes(req.method || "")) {
    res.setHeader("Allow", "GET, POST");
    return reply(res, 405, { error: "Method not allowed" });
  }

  const auth = await getAuthenticatedClient(req);
  if (auth.error) return reply(res, auth.status, { error: auth.error });

  const earlyBody = req.body && typeof req.body === "object" ? req.body : {};
  if (req.method === "POST" && String(earlyBody.action || "") === "whatsappAccountAction") {
    const operation = typeof earlyBody.operation === "string" ? earlyBody.operation.trim() : "";
    const args = earlyBody.arguments && typeof earlyBody.arguments === "object" &&
      !Array.isArray(earlyBody.arguments) ? earlyBody.arguments : {};
    const confirmed = earlyBody.confirmed === true;
    const result = await runWhatsAppAccountAction(auth.user, operation, args, confirmed);
    const status = Number.isInteger(result?.status) ? result.status : 502;
    return reply(res, status, result);
  }

  let store;
  let row;
  try {
    store = await createAccountStore(auth);
    row = await readSettings(store);
  } catch {
    return reply(res, 503, { error: "Telegram settings hazipatikani kwa sasa." });
  }


  if (req.method === "GET" && String(req.query?.view || "") === "connections") {



    try {



      const db = serviceClient();



      const { data: whatsapp, error: whatsappError } = await db.from("whatsapp_linked_devices")



        .select("status,phone_mask,last_connected_at").eq("owner_id", auth.user.id).maybeSingle();



      if (whatsappError) throw whatsappError;



      return reply(res, 200, {



        telegram: {



          connected: row?.status === "connected" && Boolean(row?.session_enc),



          status: row?.status || "not_configured",



          configured: Boolean(row?.api_id_enc && row?.api_hash_enc),



        },



        whatsapp: {



          connected: whatsapp?.status === "connected",



          status: whatsapp?.status || "disconnected",



          phoneMask: whatsapp?.phone_mask || null,



        },



      });



    } catch {



      return reply(res, 503, { error: "Connector status hazipatikani kwa sasa." });



    }



  }




  if (req.method === "GET" && String(req.query?.view || "") === "analytics") {



    if (!auth.isAdmin) return reply(res, 403, { error: "Admin access required" });
    const url = process.env.VITE_SUPABASE_URL;
    const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!url || !serviceKey) return reply(res, 503, { error: "Supabase server configuration is missing" });
    const db = createClient(url, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });
    try {
      const [eventsResult, streamsResult, downloadsResult] = await Promise.all([
        db.from("hub_media_events")
          .select("id,content_id,content_title,device_id,device_label,action,occurred_at,last_seen_at")
          .order("occurred_at", { ascending: false }).limit(300),
        db.from("hub_media_events").select("id", { count: "exact", head: true }).eq("action", "stream"),
        db.from("hub_media_events").select("id", { count: "exact", head: true }).eq("action", "download"),
      ]);
      if (eventsResult.error || streamsResult.error || downloadsResult.error) {
        console.error("[hub-analytics] query_failed", eventsResult.error?.message, streamsResult.error?.message, downloadsResult.error?.message);
        return reply(res, 503, { error: "Imeshindikana kusoma takwimu za streaming na download." });
      }
      return reply(res, 200, {
        events: eventsResult.data || [],
        totals: { streams: streamsResult.count || 0, downloads: downloadsResult.count || 0 },
      });
    } catch (error) {
      console.error("[hub-analytics] request_failed", error?.message || error);
      return reply(res, 500, { error: "Analytics haipatikani kwa sasa." });
    }
  }

  if (req.method === "GET") {
    return reply(res, 200, {
      configured: Boolean(row?.api_id_enc && row?.api_hash_enc),
      status: row?.status || "not_configured",
      phoneMask: row?.phone_mask || null,
      telegramUsername: row?.telegram_username || null,
      displayName: row?.telegram_display_name || null,
      codeDelivery: row?.code_delivery || null,
      updatedAt: row?.updated_at || null,
      proxyEnabled: Boolean(row?.proxy_enabled),
      proxyConfigured: Boolean(row?.proxy_host && row?.proxy_port && row?.proxy_secret_enc),
      proxyHost: row?.proxy_host || null,
      proxyPort: row?.proxy_port || null,
    });
  }

  const body = req.body && typeof req.body === "object" ? req.body : {};
  const action = String(body.action || "");

  if (action === "accountAction") {
    const operation = typeof body.operation === "string" ? body.operation.trim() : "";
    const values = body.arguments && typeof body.arguments === "object" &&
      !Array.isArray(body.arguments) ? body.arguments : {};
    const readOnly = ["get_profile", "list_chats", "get_messages", "list_contacts"].includes(operation);
    const allowed = new Set([
      "get_profile", "list_chats", "get_messages", "list_contacts",
      "send_message", "update_profile", "update_username", "rename_chat",
      "update_chat_about", "edit_message", "delete_message_for_me",
      "mark_read", "pin_message", "unpin_message", "mute_chat", "unmute_chat",
      "update_profile_picture", "remove_profile_picture",
      "block_contact", "unblock_contact",
    ]);
    if (!allowed.has(operation)) {
      return reply(res, 400, { error: "Kitendo hiki cha Telegram hakijaunganishwa kwenye ETUZA bado.", code: "UNSUPPORTED_ACCOUNT_ACTION" });
    }
    if (!readOnly && body.confirmed !== true) {
      return reply(res, 409, {
        error: "Thibitisha kitendo cha Telegram kabla ya kuendelea.",
        code: "USER_CONFIRMATION_REQUIRED",
      });
    }
    if (row.status !== "connected" || !row.session_enc) {
      return reply(res, 409, { error: "Unganisha Telegram personal account kwanza." });
    }

    let client;
    try {
      const credentials = await loadCredentials(row);
      client = makeClient(
        credentials.apiId,
        credentials.apiHash,
        decrypt(row.session_enc),
        row,
      );
      await client.connect();
      if (!(await client.checkAuthorization())) {
        return reply(res, 409, { error: "Telegram session imeisha. Unganisha tena." });
      }

      if (operation === "get_profile") {
        const me = await client.getMe();
        return reply(res, 200, {
          ok: true,
          profile: {
            id: me?.id != null ? String(me.id) : null,
            firstName: me?.firstName || null,
            lastName: me?.lastName || null,
            username: me?.username || null,
            phone: me?.phone || null,
            isPremium: me?.premium === true,
          },
        });
      }

      if (operation === "list_chats") {
        const rawLimit = Number(values.limit || 50);
        const limit = Number.isInteger(rawLimit) ? Math.max(1, Math.min(rawLimit, 100)) : 50;
        const dialogs = await client.getDialogs({ limit });
        const items = (dialogs || []).map((dialog) => {
          const entity = dialog?.entity || dialog;
          const peer = entity?.username ? "@" + entity.username : String(dialog?.id || "");
          const title = String(
            dialog?.title ||
            entity?.title ||
            [entity?.firstName, entity?.lastName].filter(Boolean).join(" ") ||
            entity?.username || peer || "Telegram chat"
          ).slice(0, 180);
          return {
            peer,
            title,
            username: entity?.username || null,
            unreadCount: Number(dialog?.unreadCount || 0),
            isUser: Boolean(dialog?.isUser),
            isGroup: Boolean(dialog?.isGroup),
            isChannel: Boolean(dialog?.isChannel),
          };
        });
        return reply(res, 200, { ok: true, chats: items });
      }

      if (operation === "list_contacts") {
        const contacts = await client.getContacts();
        return reply(res, 200, {
          ok: true,
          contacts: (contacts || []).slice(0, 200).map((person) => ({
            id: person?.id != null ? String(person.id) : null,
            firstName: person?.firstName || null,
            lastName: person?.lastName || null,
            username: person?.username || null,
            phone: person?.phone || null,
          })),
        });
      }

      const peer = typeof values.peer === "string" ? values.peer.trim() : "";
      if (!peer || peer.length > 200 || /[\r\n\0]/.test(peer)) {
        return reply(res, 400, { error: "Weka chat au username halali ya Telegram." });
      }
      const entity = await client.getEntity(peer);

      if (operation === "get_messages") {
        const rawLimit = Number(values.limit || 30);
        const limit = Number.isInteger(rawLimit) ? Math.max(1, Math.min(rawLimit, 50)) : 30;
        const messages = await client.getMessages(entity, { limit });
        return reply(res, 200, {
          ok: true,
          peer,
          messages: (messages || []).map((message) => ({
            id: message?.id != null ? String(message.id) : null,
            text: String(message?.message || message?.text || "").slice(0, 8000),
            senderId: message?.senderId != null ? String(message.senderId) : null,
            outgoing: Boolean(message?.out),
            date: message?.date instanceof Date
              ? message.date.toISOString()
              : Number.isFinite(Number(message?.date))
                ? new Date(Number(message.date) * 1000).toISOString()
                : null,
          })),
        });
      }

      if (operation === "send_message") {
        const message = typeof values.message === "string" ? values.message.trim() : "";
        if (!message || message.length > 4096) {
          return reply(res, 400, { error: "Ujumbe lazima uwe na herufi 1 hadi 4096." });
        }
        const sent = await client.sendMessage(entity, { message });
        return reply(res, 200, {
          ok: true,
          sent: true,
          peer,
          messageId: sent?.id != null ? String(sent.id) : null,
        });
      }

      if (operation === "update_profile_picture") {
        const encoded = typeof values.imageBase64 === "string" ? values.imageBase64 : "";
        const mimeType = typeof values.mimeType === "string" ? values.mimeType.toLowerCase() : "";
        if (!["image/jpeg", "image/png", "image/webp"].includes(mimeType) ||
            !encoded || encoded.length > 2800000 ||
            !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
          return reply(res, 400, { error: "Tuma picha ya JPG, PNG au WEBP iliyo chini ya 2 MB." });
        }
        const bytes = Buffer.from(encoded, "base64");
        if (!bytes.length || bytes.length > 2 * 1024 * 1024) {
          return reply(res, 413, { error: "Picha ya profile imezidi 2 MB." });
        }
        const signature =
          (mimeType === "image/png" && bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) ||
          (mimeType === "image/jpeg" && bytes.length > 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) ||
          (mimeType === "image/webp" && bytes.length > 12 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP");
        if (!signature) return reply(res, 415, { error: "Muundo halisi wa picha hauendani na MIME type." });
        await client.uploadProfilePhoto({ file: bytes });
        return reply(res, 200, { ok: true, changed: "profile_picture" });
      }

      if (operation === "remove_profile_picture") {
        const photos = await client.getUserPhotos("me", { limit: 1 });
        const latest = Array.isArray(photos) ? photos[0] : null;
        if (!latest) return reply(res, 200, { ok: true, changed: "profile_picture_already_empty" });
        await client.deleteProfilePhotos([latest]);
        return reply(res, 200, { ok: true, changed: "latest_profile_picture_removed" });
      }

      if (operation === "update_profile") {
        const params = {};
        if (typeof values.firstName === "string") params.firstName = values.firstName.trim().slice(0, 64);
        if (typeof values.lastName === "string") params.lastName = values.lastName.trim().slice(0, 64);
        if (typeof values.about === "string") params.about = values.about.trim().slice(0, 70);
        if (!Object.keys(params).length) return reply(res, 400, { error: "Weka jina, ukoo au bio mpya." });
        const updated = await client.updateProfile(params);
        await updateSettings(store, {
          telegram_username: updated?.username || row.telegram_username || null,
          telegram_display_name: [updated?.firstName, updated?.lastName].filter(Boolean).join(" ") || null,
          updated_by: auth.user.id,
        });
        return reply(res, 200, {
          ok: true,
          changed: "profile",
          firstName: updated?.firstName || null,
          lastName: updated?.lastName || null,
          username: updated?.username || null,
        });
      }

      if (operation === "update_username") {
        const username = typeof values.username === "string" ? values.username.trim().replace(/^@/, "") : "";
        if (!/^[A-Za-z][A-Za-z0-9_]{4,31}$/.test(username)) {
          return reply(res, 400, { error: "Telegram username iwe herufi 5 hadi 32, ianze na herufi na itumie a-z, 0-9 au underscore." });
        }
        const updated = await client.updateUsername(username);
        await updateSettings(store, {
          telegram_username: updated?.username || username,
          updated_by: auth.user.id,
        });
        return reply(res, 200, { ok: true, changed: "username", username: updated?.username || username });
      }

      if (operation === "rename_chat") {
        const title = typeof values.title === "string" ? values.title.trim() : "";
        if (!title || title.length > 128) return reply(res, 400, { error: "Jina la group/channel lazima liwe herufi 1 hadi 128." });
        await client.editTitle(entity, title);
        return reply(res, 200, { ok: true, changed: "chat_title", peer, title });
      }

      if (operation === "update_chat_about") {
        const about = typeof values.about === "string" ? values.about.trim() : "";
        if (about.length > 255) return reply(res, 400, { error: "Maelezo ya group/channel yamezidi herufi 255." });
        await client.editChatAbout(entity, about);
        return reply(res, 200, { ok: true, changed: "chat_about", peer });
      }

      if (operation === "edit_message") {
        const messageId = Number(values.messageId);
        const text = typeof values.message === "string" ? values.message.trim() : "";
        if (!Number.isSafeInteger(messageId) || messageId <= 0 || !text || text.length > 4096) {
          return reply(res, 400, { error: "Message ID na maandishi mapya vinahitajika." });
        }
        const updated = await client.editMessage(entity, { message: messageId, text });
        return reply(res, 200, { ok: true, edited: true, peer, messageId: updated?.id || messageId });
      }

      if (operation === "delete_message_for_me") {
        const messageId = Number(values.messageId);
        if (!Number.isSafeInteger(messageId) || messageId <= 0 || dialogIsChannelOrGroup(entity)) {
          return reply(res, 400, { error: "Kwa sasa futa ujumbe mmoja tu kwenye private chat. Group/channel deletion inahitaji uthibitisho tofauti." });
        }
        await client.deleteMessages(entity, [messageId], { revoke: false });
        return reply(res, 200, { ok: true, deletedForMe: true, peer, messageId });
      }

      if (operation === "mark_read") {
        const messageId = Number(values.messageId);
        if (!Number.isSafeInteger(messageId) || messageId <= 0) return reply(res, 400, { error: "Message ID si sahihi." });
        const updated = await client.markAsRead(entity, messageId);
        return reply(res, 200, { ok: true, markedRead: updated === true, peer, throughMessageId: messageId });
      }

      if (operation === "pin_message" || operation === "unpin_message") {
        const messageId = operation === "unpin_message" ? undefined : Number(values.messageId);
        if (operation === "pin_message" && (!Number.isSafeInteger(messageId) || messageId <= 0)) {
          return reply(res, 400, { error: "Message ID ya kupin si sahihi." });
        }
        await client.pinMessage(entity, messageId);
        return reply(res, 200, { ok: true, changed: operation, peer, messageId: messageId || null });
      }

      if (operation === "mute_chat" || operation === "unmute_chat") {
        const muteUntil = operation === "unmute_chat"
          ? 0
          : Math.floor(Date.now() / 1000) + Math.max(60, Math.min(Number(values.durationSeconds) || 86400, 31536000));
        const updated = await client.updateNotifySettings(entity, { muteUntil });
        return reply(res, 200, { ok: true, changed: operation, peer, updated: updated === true });
      }

      if (operation === "block_contact" || operation === "unblock_contact") {
        if (!entity?.id || entity?.className !== "User") {
          return reply(res, 400, { error: "Block/unblock inaruhusiwa kwa private user pekee." });
        }
        if (operation === "block_contact") await client.block(entity);
        else await client.unblock(entity);
        return reply(res, 200, { ok: true, changed: operation, peer });
      }

      return reply(res, 400, { error: "Telegram operation haijulikani." });
    } catch (error) {
      return reply(res, 502, { error: safeTelegramError(error) });
    } finally {
      if (client) {
        try { await client.disconnect(); } catch { /* ignore disconnected transport */ }
      }
    }
  }

  try {
    encryptionKey();
  } catch {
    return reply(res, 503, { error: "Telegram encryption key haijawekwa kwenye server." });
  }

  if (action === "saveProxy") {
    const enabled = body.enabled === true;
    const host = String(body.host ?? row?.proxy_host ?? "").trim();
    const portText = String(body.port ?? row?.proxy_port ?? "").trim();
    const port = portText ? Number(portText) : null;
    const secretInput = typeof body.secret === "string" ? body.secret.trim() : "";
    const secretEnc = secretInput ? encrypt(secretInput) : (row?.proxy_secret_enc || null);

    if (host && (!/^[a-z0-9.-]+$/i.test(host) || host.includes(".."))) {
      return reply(res, 400, { error: "MTProxy host si sahihi." });
    }
    if (portText && (!Number.isInteger(port) || port < 1 || port > 65535)) {
      return reply(res, 400, { error: "MTProxy port lazima iwe kati ya 1 na 65535." });
    }
    if (enabled && (!host || !port || !secretEnc)) {
      return reply(res, 400, { error: "Weka host, port na secret ya MTProxy kabla ya kuiwasha." });
    }
    try {
      await updateSettings(store, {
        proxy_enabled: enabled,
        proxy_host: host || null,
        proxy_port: port,
        proxy_secret_enc: secretEnc,
        updated_by: auth.user.id,
      });
      return reply(res, 200, {
        ok: true,
        proxyEnabled: enabled,
        proxyConfigured: Boolean(host && port && secretEnc),
        proxyHost: host || null,
        proxyPort: port,
      });
    } catch {
      return reply(res, 503, { error: "Mipangilio ya MTProxy haijahifadhiwa. Hakikisha database migration imewekwa." });
    }
  }

  if (action === "testProxy") {
    if (!row?.proxy_enabled) return reply(res, 409, { error: "Washa MTProxy na hifadhi mipangilio kwanza." });
    if (row.status !== "connected" || !row.session_enc) {
      return reply(res, 409, { error: "Unganisha akaunti ya Telegram kwanza kabla ya kupima proxy." });
    }
    let client;
    try {
      const credentials = await loadCredentials(row);
      client = makeClient(credentials.apiId, credentials.apiHash, decrypt(row.session_enc), row);
      await client.connect();
      const authorized = await client.checkAuthorization();
      if (!authorized) return reply(res, 409, { error: "Proxy imefikiwa lakini Telegram session imeisha. Unganisha tena." });
      return reply(res, 200, { ok: true, message: "MTProxy imeunganishwa na Telegram kwa mafanikio." });
    } catch (error) {
      return reply(res, 502, { error: safeTelegramError(error) });
    } finally {
      if (client) {
        try { await client.disconnect(); } catch { /* ignore test connection cleanup */ }
      }
    }
  }

  if (action === "saveCredentials") {
    if (!auth.isAdmin) return reply(res, 403, { error: "Telegram API credentials are managed in ETUZA HUB." });
    const apiId = Number(body.apiId);
    const apiHash = String(body.apiHash || "").trim();
    if (!Number.isSafeInteger(apiId) || apiId <= 0 || !/^[a-f0-9]{32}$/i.test(apiHash)) {
      return reply(res, 400, { error: "Weka API ID ya namba na API HASH yenye herufi/namba 32." });
    }
    const { error } = await auth.client.from("hub_telegram_settings").upsert({
      id: 1,
      api_id_enc: encrypt(String(apiId)),
      api_hash_enc: encrypt(apiHash),
      phone_enc: null,
      phone_code_hash_enc: null,
      session_enc: null,
      status: "credentials_saved",
      phone_mask: null,
      telegram_user_id: null,
      telegram_username: null,
      telegram_display_name: null,
      code_delivery: null,
      login_expires_at: null,
      code_attempts: 0,
      updated_by: auth.user.id,
      updated_at: new Date().toISOString(),
    }, { onConflict: "id" });
    if (error) return reply(res, 400, { error: "API credentials hazijahifadhiwa. Angalia ruhusa za admin." });
    return reply(res, 200, { ok: true, status: "credentials_saved" });
  }

  if (!row?.api_id_enc || !row?.api_hash_enc) {
    return reply(res, 400, { error: "Weka na uhifadhi API ID pamoja na API HASH kwanza." });
  }

  if (action === "sendCode") {
    const phone = String(body.phone || "").trim();
    if (!/^\+[1-9]\d{7,14}$/.test(phone)) {
      return reply(res, 400, { error: "Weka namba kwa muundo wa kimataifa, mfano +2557XXXXXXXX." });
    }
    let client;
    try {
      const credentials = await loadCredentials(row);
      client = makeClient(credentials.apiId, credentials.apiHash, "", row);
      await withTimeout(client.connect(), 10000, "TELEGRAM_REQUEST_TIMEOUT");
      const result = await withTimeout(client.sendCode(credentials, phone), 15000, "TELEGRAM_REQUEST_TIMEOUT");
      if (result.emailRequired || result.emailCodeSent) {
        return reply(res, 409, { error: "Telegram imeomba uthibitisho wa email kwa login hii. Kwa sasa tumia namba/session iliyowahi kuidhinishwa au jaribu baadaye." });
      }
      const session = client.session.save();
      await updateSettings(store, {
        phone_enc: encrypt(phone),
        phone_code_hash_enc: encrypt(result.phoneCodeHash),
        session_enc: encrypt(session),
        status: "code_sent",
        phone_mask: maskPhone(phone),
        code_delivery: result.isCodeViaApp ? "telegram_app" : "sms_or_telegram",
        login_expires_at: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
        code_attempts: 0,
        telegram_user_id: null,
        telegram_username: null,
        telegram_display_name: null,
        updated_by: auth.user.id,
      });
      return reply(res, 200, {
        ok: true,
        status: "code_sent",
        phoneMask: maskPhone(phone),
        codeDelivery: result.isCodeViaApp ? "telegram_app" : "sms_or_telegram",
      });
    } catch (error) {
      return reply(res, 400, { error: safeTelegramError(error) });
    } finally {
      if (client) {
        try { await client.disconnect(); } catch { /* do not expose transport details */ }
      }
    }
  }

  if (action === "verifyCode") {
    const code = String(body.code || "").replace(/\s/g, "");
    if (!/^\d{4,8}$/.test(code)) return reply(res, 400, { error: "Weka code ya Telegram yenye tarakimu 4 hadi 8." });
    if (row.status !== "code_sent" || !row.phone_enc || !row.phone_code_hash_enc || !row.session_enc) {
      return reply(res, 409, { error: "Tuma code mpya kabla ya kuthibitisha." });
    }
    if (!row.login_expires_at || new Date(row.login_expires_at).getTime() <= Date.now()) {
      return reply(res, 410, { error: "Code imeisha muda. Tuma code mpya." });
    }
    if (Number(row.code_attempts || 0) >= 8) return reply(res, 429, { error: "Majaribio yamefika kikomo. Tuma code mpya." });

    let client;
    try {
      const credentials = await loadCredentials(row);
      const phone = decrypt(row.phone_enc);
      const phoneCodeHash = decrypt(row.phone_code_hash_enc);
      client = makeClient(credentials.apiId, credentials.apiHash, decrypt(row.session_enc), row);
      await client.connect();
      try {
        const result = await client.invoke(new Api.auth.SignIn({
          phoneNumber: phone,
          phoneCodeHash,
          phoneCode: code,
        }));
        if (result?.className === "auth.AuthorizationSignUpRequired") {
          return reply(res, 409, { error: "Namba hii haijaingia kwenye akaunti iliyopo. ETUZA HUB haitafungua akaunti mpya ya Telegram." });
        }
        const user = result?.user || await client.getMe();
        await updateSettings(store, {
          session_enc: encrypt(client.session.save()),
          status: "connected",
          phone_code_hash_enc: null,
          login_expires_at: null,
          code_attempts: 0,
          telegram_user_id: user?.id != null ? String(user.id) : null,
          telegram_username: user?.username || null,
          telegram_display_name: [user?.firstName, user?.lastName].filter(Boolean).join(" ") || null,
          updated_by: auth.user.id,
        });
        return reply(res, 200, {
          ok: true,
          status: "connected",
          telegramUsername: user?.username || null,
          displayName: [user?.firstName, user?.lastName].filter(Boolean).join(" ") || null,
        });
      } catch (error) {
        const errorName = String(error?.errorMessage || error?.message || "");
        if (/SESSION_PASSWORD_NEEDED/i.test(errorName)) {
          await updateSettings(store, {
            session_enc: encrypt(client.session.save()),
            status: "password_required",
            code_attempts: 0,
            updated_by: auth.user.id,
          });
          return reply(res, 200, { ok: true, status: "password_required", needsPassword: true });
        }
        await updateSettings(store, { code_attempts: Number(row.code_attempts || 0) + 1 });
        return reply(res, 400, { error: safeTelegramError(error) });
      }
    } catch (error) {
      return reply(res, 400, { error: safeTelegramError(error) });
    } finally {
      if (client) {
        try { await client.disconnect(); } catch { /* do not expose transport details */ }
      }
    }
  }

  if (action === "verifyPassword") {
    const password = typeof body.password === "string" ? body.password : "";
    if (!password || password.length > 1024) return reply(res, 400, { error: "Weka Two-Step Verification password." });
    if (row.status !== "password_required" || !row.session_enc) {
      return reply(res, 409, { error: "Telegram haijaomba Two-Step Verification password." });
    }
    let client;
    try {
      const credentials = await loadCredentials(row);
      client = makeClient(credentials.apiId, credentials.apiHash, decrypt(row.session_enc), row);
      await client.connect();
      const user = await client.signInWithPassword(credentials, {
        password: async () => password,
        onError: async () => true,
      });
      const me = user || await client.getMe();
      await updateSettings(store, {
        session_enc: encrypt(client.session.save()),
        status: "connected",
        phone_code_hash_enc: null,
        login_expires_at: null,
        code_attempts: 0,
        telegram_user_id: me?.id != null ? String(me.id) : null,
        telegram_username: me?.username || null,
        telegram_display_name: [me?.firstName, me?.lastName].filter(Boolean).join(" ") || null,
        updated_by: auth.user.id,
      });
      return reply(res, 200, {
        ok: true,
        status: "connected",
        telegramUsername: me?.username || null,
        displayName: [me?.firstName, me?.lastName].filter(Boolean).join(" ") || null,
      });
    } catch (error) {
      return reply(res, 400, { error: safeTelegramError(error) });
    } finally {
      if (client) {
        try { await client.disconnect(); } catch { /* do not expose transport details */ }
      }
    }
  }

  if (["listDialogs", "getMessages", "sendMessage"].includes(action)) {
    if (row.status !== "connected" || !row.session_enc) {
      return reply(res, 409, { error: "Unganisha Telegram personal account kwanza." });
    }

    let client;
    try {
      const credentials = await loadCredentials(row);
      client = makeClient(
        credentials.apiId,
        credentials.apiHash,
        decrypt(row.session_enc),
        row,
      );
      await client.connect();
      const authorized = await client.checkAuthorization();
      if (!authorized) {
        return reply(res, 409, { error: "Telegram session imeisha. Unganisha tena." });
      }

      if (action === "listDialogs") {
        const requestedLimit = Number(body.limit || 40);
        const limit = Number.isInteger(requestedLimit)
          ? Math.max(1, Math.min(requestedLimit, 100))
          : 40;
        const dialogs = await client.getDialogs({ limit });
        const items = await Promise.all((dialogs || []).map(async (dialog) => {
          const entity = dialog?.entity || dialog;
          let peerId = "";
          try {
            peerId = String(await client.getPeerId(entity));
          } catch {
            peerId = String(dialog?.id || "");
          }
          const title = String(
            dialog?.title ||
            entity?.title ||
            [entity?.firstName, entity?.lastName].filter(Boolean).join(" ") ||
            entity?.username ||
            peerId ||
            "Telegram chat"
          ).slice(0, 180);
          return {
            id: peerId,
            peer: entity?.username ? "@" + entity.username : peerId,
            title,
            username: entity?.username || null,
            unreadCount: Number(dialog?.unreadCount || 0),
            isUser: Boolean(dialog?.isUser),
            isGroup: Boolean(dialog?.isGroup),
            isChannel: Boolean(dialog?.isChannel),
          };
        }));
        return reply(res, 200, { ok: true, dialogs: items });
      }

      const peer = String(body.peer || "").trim();
      if (!peer || peer.length > 200 || /[\r\n\0]/.test(peer)) {
        return reply(res, 400, { error: "Chagua chat halali ya Telegram kwanza." });
      }
      const entity = await client.getEntity(peer);

      if (action === "getMessages") {
        const requestedLimit = Number(body.limit || 20);
        const limit = Number.isInteger(requestedLimit)
          ? Math.max(1, Math.min(requestedLimit, 50))
          : 20;
        const messages = await client.getMessages(entity, { limit });
        return reply(res, 200, {
          ok: true,
          peer,
          messages: (messages || []).map((message) => ({
            id: message?.id != null ? String(message.id) : null,
            text: String(message?.message || message?.text || "").slice(0, 8000),
            senderId: message?.senderId != null ? String(message.senderId) : null,
            outgoing: Boolean(message?.out),
            date: message?.date instanceof Date
              ? message.date.toISOString()
              : Number.isFinite(Number(message?.date))
                ? new Date(Number(message.date) * 1000).toISOString()
                : null,
          })),
        });
      }

      const message = typeof body.message === "string" ? body.message.trim() : "";
      if (!message || message.length > 4096) {
        return reply(res, 400, { error: "Ujumbe lazima uwe na herufi 1 hadi 4096." });
      }
      if (body.confirmed !== true) {
        return reply(res, 409, {
          error: "Thibitisha kutuma ujumbe kabla ya kuendelea.",
          code: "USER_CONFIRMATION_REQUIRED",
        });
      }
      const sent = await client.sendMessage(entity, { message });
      return reply(res, 200, {
        ok: true,
        sent: true,
        peer,
        messageId: sent?.id != null ? String(sent.id) : null,
      });
    } catch (error) {
      return reply(res, 502, { error: safeTelegramError(error) });
    } finally {
      if (client) {
        try { await client.disconnect(); } catch { /* ignore disconnected transport */ }
      }
    }
  }

  if (action === "disconnect") {
    let client;
    try {
      if (row.session_enc) {
        const credentials = await loadCredentials(row);
        client = makeClient(credentials.apiId, credentials.apiHash, decrypt(row.session_enc), row);
        await client.connect();
        try { await client.logOut(); } catch { /* clear locally even if Telegram already revoked it */ }
      }
    } catch {
      // The stored authorization can already be revoked; it must still be cleared locally.
    } finally {
      if (client) {
        try { await client.disconnect(); } catch { /* ignore disconnected transport */ }
      }
    }
    await updateSettings(store, {
      phone_enc: null,
      phone_code_hash_enc: null,
      session_enc: null,
      status: "credentials_saved",
      phone_mask: null,
      telegram_user_id: null,
      telegram_username: null,
      telegram_display_name: null,
      code_delivery: null,
      login_expires_at: null,
      code_attempts: 0,
      updated_by: auth.user.id,
    });
    return reply(res, 200, { ok: true, status: "credentials_saved" });
  }

  return reply(res, 400, { error: "Telegram action haijulikani." });
}



const websocketServer = new WebSocketServer({
  noServer: true,
  maxPayload: 16 * 1024,
  perMessageDeflate: false,
});

const server = createServer();

function rejectUpgrade(socket, status, message) {
  const body = String(message || "Connection rejected.");
  const reason = status === 401 ? "Unauthorized"
    : status === 403 ? "Forbidden"
      : status === 404 ? "Not Found"
        : status === 409 ? "Conflict"
          : "Service Unavailable";
  try {
    socket.write(
      "HTTP/1.1 " + status + " " + reason + "\r\n" +
      "Connection: close\r\n" +
      "Content-Type: text/plain; charset=utf-8\r\n" +
      "Content-Length: " + Buffer.byteLength(body) + "\r\n\r\n" +
      body
    );
  } finally {
    socket.destroy();
  }
}

function readJsonBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error("REQUEST_BODY_TOO_LARGE"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!size) {
        resolve({});
        return;
      }
      const raw = Buffer.concat(chunks).toString("utf8");
      try {
        const parsed = JSON.parse(raw);
        resolve(parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {});
      } catch {
        reject(new Error("INVALID_JSON"));
      }
    });
    req.on("error", reject);
  });
}

server.on("request", (req, res) => {
  const parsedUrl = new URL(req.url || "/", "http://localhost");
  req.query = Object.fromEntries(parsedUrl.searchParams.entries());

  const dispatch = async () => {
    if (req.method === "GET" || req.method === "HEAD") {
      req.body = {};
    } else if (req.headers["content-type"]?.toLowerCase().includes("application/json")) {
      req.body = await readJsonBody(req);
    } else {
      req.body = {};
    }
    await handler(req, res);
  };

  dispatch().catch((error) => {
    const status = error?.message === "REQUEST_BODY_TOO_LARGE" ? 413
      : error?.message === "INVALID_JSON" ? 400 : 500;
    if (res.headersSent) {
      res.destroy();
      return;
    }
    reply(res, status, {
      error: status === 413 ? "Request body imezidi ukubwa unaoruhusiwa."
        : status === 400 ? "JSON request si sahihi."
          : "Telegram API haijaweza kukamilisha ombi.",
    });
  });
});

server.on("upgrade", async (req, socket, head) => {
  let parsedUrl;
  try {
    parsedUrl = new URL(req.url || "/", "http://localhost");
  } catch {
    rejectUpgrade(socket, 404, "Invalid WebSocket URL.");
    return;
  }
  if (
    req.method !== "GET" ||
    String(req.headers.upgrade || "").toLowerCase() !== "websocket" ||
    parsedUrl.searchParams.get("mode") !== "whatsapp"
  ) {
    rejectUpgrade(socket, 404, "WebSocket endpoint not found.");
    return;
  }

  try {
    const auth = await getAuthenticatedClient(req);
    if (auth.error) {
      rejectUpgrade(socket, auth.status || 401, auth.error);
      return;
    }
    websocketServer.handleUpgrade(req, socket, head, (ws) => {
      websocketServer.emit("connection", ws, req, auth.user);
    });
  } catch {
    rejectUpgrade(socket, 503, "Unable to authenticate WhatsApp connection.");
  }
});

websocketServer.on("connection", (ws, req, user) => {
  void runWhatsAppLinkedDeviceSession(ws, user).catch((error) => {
    console.error("[whatsapp-linked-device] session_start_failed", {
      ownerId: user?.id || "unknown",
      message: String(error?.message || "unknown").slice(0, 120),
    });
    try { ws.close(1011, "session start failed"); } catch { /* closing */ }
  });
});

export default server;
