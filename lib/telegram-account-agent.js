import { createDecipheriv, randomUUID } from "node:crypto";
import { mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Api, TelegramClient } from "teleproto";
import { StringSession } from "teleproto/sessions";
import { telegramProxyTransport } from "./telegram-proxy.js";

function decrypt(value) {
  const [version, iv, data, tag] = String(value || "").split(".");
  if (version !== "v1" || !iv || !data || !tag) {
    throw new Error("TELEGRAM_ENCRYPTED_SETTING_INVALID");
  }
  const key = Buffer.from(process.env.TELEGRAM_SECRET_ENCRYPTION_KEY || "", "base64");
  if (key.length !== 32) throw new Error("TELEGRAM_ENCRYPTION_NOT_CONFIGURED");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([
    decipher.update(Buffer.from(data, "base64url")),
    decipher.final(),
  ]).toString("utf8");
}

function safeError(error) {
  const value = String(error?.errorMessage || error?.message || "");
  if (/FLOOD_WAIT_(\d+)/i.test(value)) {
    const seconds = value.match(/FLOOD_WAIT_(\d+)/i)?.[1];
    return "Telegram imeweka kikomo cha maombi. Subiri sekunde " + seconds + " kisha ujaribu tena.";
  }
  if (/AUTH_KEY_UNREGISTERED|SESSION_REVOKED|AUTH_KEY_DUPLICATED/i.test(value)) {
    return "Telegram session imeisha au imekatishwa. Unganisha akaunti tena.";
  }
  if (/USERNAME_OCCUPIED/i.test(value)) return "Username hiyo tayari inatumiwa na akaunti nyingine.";
  if (/USERNAME_INVALID/i.test(value)) return "Username si halali kwa masharti ya Telegram.";
  if (/CHAT_ADMIN_REQUIRED|CHAT_WRITE_FORBIDDEN|USER_NOT_PARTICIPANT/i.test(value)) {
    return "Telegram haikuruhusu kitendo hiki kwenye chat hiyo. Kagua ruhusa zako.";
  }
  return "Telegram haikuweza kukamilisha kitendo hicho. Kagua chat na ruhusa, kisha ujaribu tena.";
}

function toISO(value) {
  if (value instanceof Date) return value.toISOString();
  const number = Number(value);
  return Number.isFinite(number) && number > 0
    ? new Date(number * 1000).toISOString()
    : null;
}

function safePhotoInput(body) {
  const mimeType = String(body?.mimeType || "").toLowerCase();
  const encoded = typeof body?.imageBase64 === "string" ? body.imageBase64 : "";
  if (!["image/jpeg", "image/png", "image/webp"].includes(mimeType)) {
    throw new Error("Chagua JPG, PNG au WEBP kwa picha ya profile.");
  }
  if (!encoded || encoded.length > 2800000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
    throw new Error("Picha si sahihi au imezidi ukubwa unaoruhusiwa.");
  }
  const bytes = Buffer.from(encoded, "base64");
  if (!bytes.length || bytes.length > 2 * 1024 * 1024) {
    throw new Error("Picha ya profile lazima iwe chini ya 2 MB.");
  }
  const valid =
    (mimeType === "image/png" && bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) ||
    (mimeType === "image/jpeg" && bytes.length > 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) ||
    (mimeType === "image/webp" && bytes.length > 12 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP");
  if (!valid) throw new Error("Muundo wa picha hauendani na aina iliyotajwa.");
  const extension = mimeType === "image/jpeg" ? "jpg" : mimeType === "image/png" ? "png" : "webp";
  return { bytes, extension };
}

export async function executeTelegramAccountAction(authClient, request = {}) {
  const action = String(request.action || "");
  const { data: row, error: settingsError } = await authClient
    .from("hub_telegram_settings")
    .select("*")
    .eq("id", 1)
    .maybeSingle();
  if (settingsError) throw new Error("Telegram settings hazipatikani.");
  if (!row?.session_enc || row.status !== "connected") {
    throw new Error("Telegram personal account haijaunganishwa.");
  }

  let client;
  let tempDirectory;
  try {
    const apiId = Number(decrypt(row.api_id_enc));
    const apiHash = decrypt(row.api_hash_enc);
    const session = decrypt(row.session_enc);
    if (!Number.isSafeInteger(apiId) || apiId <= 0 || !/^[a-f0-9]{32}$/i.test(apiHash)) {
      throw new Error("Telegram API credentials zilizohifadhiwa si sahihi.");
    }
    const transport = telegramProxyTransport(row);
    client = new TelegramClient(new StringSession(session), apiId, apiHash, {
      connectionRetries: 2,
      ...(transport ? { transport } : {}),
    });
    await client.connect();
    if (!(await client.checkAuthorization())) {
      throw new Error("Telegram session imeisha. Unganisha tena.");
    }

    if (action === "get_profile") {
      const me = await client.getMe();
      return {
        provider: "telegram",
        action,
        profile: {
          id: me?.id != null ? String(me.id) : null,
          firstName: String(me?.firstName || ""),
          lastName: String(me?.lastName || ""),
          username: me?.username || null,
          phone: me?.phone || null,
          premium: me?.premium === true,
        },
      };
    }

    if (action === "list_dialogs") {
      const limit = Math.max(1, Math.min(50, Number(request.limit) || 30));
      const dialogs = await client.getDialogs({ limit });
      const items = await Promise.all((dialogs || []).map(async (dialog) => {
        const entity = dialog?.entity || dialog;
        let peer = "";
        try {
          peer = String(await client.getPeerId(entity));
        } catch {
          peer = String(dialog?.id || "");
        }
        return {
          peer: entity?.username ? "@" + entity.username : peer,
          title: String(
            dialog?.title ||
            entity?.title ||
            [entity?.firstName, entity?.lastName].filter(Boolean).join(" ") ||
            entity?.username ||
            peer ||
            "Telegram chat"
          ).slice(0, 180),
          username: entity?.username || null,
          unreadCount: Number(dialog?.unreadCount || 0),
          isUser: Boolean(dialog?.isUser),
          isGroup: Boolean(dialog?.isGroup),
          isChannel: Boolean(dialog?.isChannel),
          date: toISO(dialog?.date),
        };
      }));
      return { provider: "telegram", action, dialogs: items };
    }

    if (action === "list_contacts") {
      const users = await client.getContacts();
      return {
        provider: "telegram",
        action,
        contacts: (users || []).slice(0, 100).map((user) => ({
          id: user?.id != null ? String(user.id) : null,
          firstName: String(user?.firstName || ""),
          lastName: String(user?.lastName || ""),
          username: user?.username || null,
          phone: user?.phone || null,
          deleted: user?.deleted === true,
        })),
      };
    }

    if (action === "update_profile") {
      const firstName = typeof request.firstName === "string" ? request.firstName.trim() : "";
      const lastName = typeof request.lastName === "string" ? request.lastName.trim() : "";
      const about = typeof request.about === "string" ? request.about.trim() : "";
      if (firstName.length > 64 || lastName.length > 64 || about.length > 70) {
        throw new Error("Jina lina kikomo cha herufi 64 na bio ya Telegram herufi 70.");
      }
      if (!firstName && !lastName && request.about === undefined) {
        throw new Error("Taja jina la kwanza, jina la mwisho au bio unayotaka kubadilisha.");
      }
      const fields = {};
      if (request.firstName !== undefined) fields.firstName = firstName;
      if (request.lastName !== undefined) fields.lastName = lastName;
      if (request.about !== undefined) fields.about = about;
      const me = await client.updateProfile(fields);
      return {
        provider: "telegram",
        action,
        profile: {
          firstName: String(me?.firstName || ""),
          lastName: String(me?.lastName || ""),
          username: me?.username || null,
        },
      };
    }

    if (action === "update_username") {
      const username = String(request.username || "").trim().replace(/^@/, "");
      if (!/^[A-Za-z][A-Za-z0-9_]{4,31}$/.test(username)) {
        throw new Error("Telegram username lazima ianze na herufi na iwe na herufi 5 hadi 32.");
      }
      const me = await client.updateUsername(username);
      return {
        provider: "telegram",
        action,
        username: me?.username || username,
      };
    }

    if (action === "upload_profile_photo") {
      const { bytes, extension } = safePhotoInput(request);
      tempDirectory = join(tmpdir(), "etuza-telegram-" + randomUUID());
      await mkdir(tempDirectory, { recursive: true, mode: 0o700 });
      const filePath = join(tempDirectory, "profile." + extension);
      await writeFile(filePath, bytes, { mode: 0o600 });
      await client.uploadProfilePhoto({ file: filePath });
      return { provider: "telegram", action, updated: true };
    }

    if (action === "remove_profile_photo") {
      const me = await client.getMe();
      const photos = await client.getUserPhotos(me, { limit: 1 });
      if (!photos?.length) return { provider: "telegram", action, removed: false, note: "Akaunti haina picha ya profile." };
      await client.deleteProfilePhotos([photos[0]]);
      return { provider: "telegram", action, removed: true };
    }

    const peer = String(request.target || request.peer || "").trim();
    if (!peer || peer.length > 200 || /[\r\n\0]/.test(peer)) {
      throw new Error("Taja chat, group au channel unayotaka.");
    }
    const entity = await client.getEntity(peer);

    if (action === "get_messages") {
      const limit = Math.max(1, Math.min(30, Number(request.limit) || 15));
      const messages = await client.getMessages(entity, { limit });
      return {
        provider: "telegram",
        action,
        target: peer,
        messages: (messages || []).map((message) => ({
          id: message?.id != null ? String(message.id) : null,
          text: String(message?.message || message?.text || "").slice(0, 4000),
          senderId: message?.senderId != null ? String(message.senderId) : null,
          outgoing: Boolean(message?.out),
          date: toISO(message?.date),
          media: Boolean(message?.media),
        })),
      };
    }

    if (action === "send_message") {
      const message = typeof request.message === "string" ? request.message.trim() : "";
      if (!message || message.length > 4096) throw new Error("Ujumbe lazima uwe na herufi 1 hadi 4096.");
      const sent = await client.sendMessage(entity, { message });
      return {
        provider: "telegram",
        action,
        sent: true,
        target: peer,
        messageId: sent?.id != null ? String(sent.id) : null,
      };
    }

    if (action === "rename_chat") {
      const title = String(request.value || "").trim();
      if (!title || title.length > 128) throw new Error("Jina la group/channel lazima liwe herufi 1 hadi 128.");
      await client.editTitle(entity, title);
      return { provider: "telegram", action, target: peer, newTitle: title };
    }

    if (action === "set_chat_photo") {
      const { bytes, extension } = safePhotoInput(request);
      tempDirectory = join(tmpdir(), "etuza-telegram-chat-" + randomUUID());
      await mkdir(tempDirectory, { recursive: true, mode: 0o700 });
      const filePath = join(tempDirectory, "profile." + extension);
      await writeFile(filePath, bytes, { mode: 0o600 });
      await client.editPhoto(entity, filePath);
      return { provider: "telegram", action, target: peer, updated: true };
    }

    if (action === "mark_read") {
      const messageId = request.messageId != null ? Number(request.messageId) : undefined;
      if (messageId !== undefined && (!Number.isSafeInteger(messageId) || messageId <= 0)) {
        throw new Error("Message ID si sahihi.");
      }
      await client.markAsRead(entity, messageId);
      return { provider: "telegram", action, target: peer, markedRead: true };
    }

    if (action === "pin_message") {
      const messageId = Number(request.messageId);
      if (!Number.isSafeInteger(messageId) || messageId <= 0) throw new Error("Message ID si sahihi.");
      await client.pinMessage(entity, messageId);
      return { provider: "telegram", action, target: peer, pinned: true, messageId };
    }

    if (action === "edit_message") {
      const messageId = Number(request.messageId);
      const text = typeof request.message === "string" ? request.message.trim() : "";
      if (!Number.isSafeInteger(messageId) || messageId <= 0 || !text || text.length > 4096) {
        throw new Error("Message ID na maandishi mapya vinahitajika.");
      }
      const edited = await client.editMessage(entity, { message: messageId, text });
      return { provider: "telegram", action, target: peer, edited: true, messageId: edited?.id ?? messageId };
    }

    throw new Error("Kitendo hicho cha Telegram hakijaungwa mkono kwenye messaging agent.");
  } catch (error) {
    throw new Error(safeError(error));
  } finally {
    if (client) {
      try { await client.disconnect(); } catch { /* session cleanup */ }
    }
    if (tempDirectory) {
      try { await rm(tempDirectory, { recursive: true, force: true }); } catch { /* temp cleanup */ }
    }
  }
}
