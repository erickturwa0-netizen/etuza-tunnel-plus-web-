import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { WebSocketServer } from "ws";
import { createClient } from "@supabase/supabase-js";
import { Api, TelegramClient } from "teleproto";
import { StringSession } from "teleproto/sessions";
import { telegramProxyTransport } from "../lib/telegram-proxy.js";
import { runWhatsAppLinkedDeviceSession, runWhatsAppAccountAction } from "../server/whatsapp-agent/src/live-session.mjs";
import { executeMessagingAction } from "../lib/messaging-command-agent.js";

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

function safeTelegramError(error) {
  const value = String(error?.errorMessage || error?.message || "");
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

async function readSettings(db) {
  const { data, error } = await db.from("hub_telegram_settings").select("*").eq("id", 1).maybeSingle();
  if (error) throw new Error("Telegram settings are unavailable");
  return data;
}

async function updateSettings(db, values) {
  const { error } = await db.from("hub_telegram_settings").update({
    ...values,
    updated_at: new Date().toISOString(),
  }).eq("id", 1);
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

async function handler(req, res) {
  if (!["GET", "POST"].includes(req.method || "")) {
    res.setHeader("Allow", "GET, POST");
    return reply(res, 405, { error: "Method not allowed" });
  }

  const auth = await getAdminClient(req);
  if (auth.error) return reply(res, auth.status, { error: auth.error });

  let row;
  try {
    row = await readSettings(auth.client);
  } catch {
    return reply(res, 503, { error: "Telegram settings hazipatikani kwa sasa." });
  }


  if (req.method === "GET" && String(req.query?.view || "") === "analytics") {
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

  // Account-wide AI actions are dispatched before Telegram-only encryption checks.
  if (action === "whatsappAccountAction" || action === "accountAction") {
    const platform = action === "whatsappAccountAction" ? "whatsapp" : "telegram";
    const result = await executeMessagingAction(auth.client, auth.user, {
      platform,
      operation: body.operation,
      arguments: body.arguments,
      confirmed: body.confirmed === true,
    });
    return reply(res, result.status, result.body);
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
      await updateSettings(auth.client, {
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
      await client.connect();
      const result = await client.sendCode(credentials, phone);
      if (result.emailRequired || result.emailCodeSent) {
        return reply(res, 409, { error: "Telegram imeomba uthibitisho wa email kwa login hii. Kwa sasa tumia namba/session iliyowahi kuidhinishwa au jaribu baadaye." });
      }
      const session = client.session.save();
      await updateSettings(auth.client, {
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
        await updateSettings(auth.client, {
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
          await updateSettings(auth.client, {
            session_enc: encrypt(client.session.save()),
            status: "password_required",
            code_attempts: 0,
            updated_by: auth.user.id,
          });
          return reply(res, 200, { ok: true, status: "password_required", needsPassword: true });
        }
        await updateSettings(auth.client, { code_attempts: Number(row.code_attempts || 0) + 1 });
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
      await updateSettings(auth.client, {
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
    await updateSettings(auth.client, {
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
    const auth = await getAdminClient(req);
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
