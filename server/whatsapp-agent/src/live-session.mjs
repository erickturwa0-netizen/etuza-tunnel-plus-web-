import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { createClient } from "@supabase/supabase-js";
import makeWASocket, {
  BufferJSON,
  Browsers,
  DisconnectReason,
  initAuthCreds,
  makeCacheableSignalKeyStore,
} from "@whiskeysockets/baileys";
import pino from "pino";
import sharp from "sharp";
import { GROUP_ACTIONS, createPolicyContext } from "./policy.mjs";
import { runGroupActionPolicyGraph } from "./group-agent-graph.mjs";

const logger = pino({ level: "silent" });
const activeOwners = new Map();

function serviceClient() {
  const url = process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("WHATSAPP_DATABASE_NOT_CONFIGURED");
  return createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
}

function encryptionKey() {
  const value = Buffer.from(process.env.WHATSAPP_SECRET_ENCRYPTION_KEY || "", "base64");
  if (value.length !== 32) throw new Error("WHATSAPP_ENCRYPTION_KEY_NOT_CONFIGURED");
  return value;
}

function sealJson(value) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(), iv);
  const serialized = JSON.stringify(value, BufferJSON.replacer);
  const ciphertext = Buffer.concat([cipher.update(serialized, "utf8"), cipher.final()]);
  return {
    ciphertext: ciphertext.toString("base64"),
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
  };
}

function openJson(row, ciphertextField, ivField, tagField) {
  const decipher = createDecipheriv(
    "aes-256-gcm",
    encryptionKey(),
    Buffer.from(row[ivField], "base64"),
  );
  decipher.setAuthTag(Buffer.from(row[tagField], "base64"));
  const value = Buffer.concat([
    decipher.update(Buffer.from(row[ciphertextField], "base64")),
    decipher.final(),
  ]).toString("utf8");
  return JSON.parse(value, BufferJSON.reviver);
}

function safeSend(ws, payload) {
  if (ws.readyState === 1) {
    try { ws.send(JSON.stringify(payload)); } catch { /* socket is closing */ }
  }
}

function maskJid(jid) {
  const digits = String(jid || "").split("@")[0].split(":")[0].replace(/\D/g, "");
  return digits.length >= 4 ? "••••" + digits.slice(-3) : "••••";
}

function cleanGroupJid(value) {
  const groupJid = typeof value === "string" ? value.trim() : "";
  return /^[0-9]+-[0-9]+@g\.us$/.test(groupJid) ? groupJid : null;
}

function normalizeParticipant(value) {
  const raw = typeof value === "string" ? value.trim() : "";
  const digits = raw.replace(/^\+/, "").replace(/\D/g, "");
  if (!/^[1-9]\d{7,14}$/.test(digits)) return null;
  return digits + "@s.whatsapp.net";
}

function isOwnAdmin(metadata, ownJid) {
  const ownBase = String(ownJid || "").split("@")[0].split(":")[0];
  const participant = (metadata?.participants || []).find((item) => {
    const ids = [item?.id, item?.phoneNumber, item?.jid].filter(Boolean).map(String);
    return ids.some((id) =>
      id === ownJid || id.split("@")[0].split(":")[0] === ownBase
    );
  });
  return Boolean(participant?.admin === "admin" || participant?.admin === "superadmin");
}

async function ensureDeviceRow(db, ownerId) {
  const { error } = await db.from("whatsapp_linked_devices").upsert(
    { owner_id: ownerId, status: "disconnected" },
    { onConflict: "owner_id", ignoreDuplicates: true },
  );
  if (error) throw new Error("WHATSAPP_DEVICE_ROW_CREATE_FAILED");
  const { data, error: readError } = await db.from("whatsapp_linked_devices")
    .select("*").eq("owner_id", ownerId).maybeSingle();
  if (readError || !data) throw new Error("WHATSAPP_DEVICE_ROW_READ_FAILED");
  return data;
}

function makeSignalKeyStore(db, ownerId) {
  return {
    async get(type, ids) {
      if (!Array.isArray(ids) || ids.length === 0) return {};
      const { data, error } = await db.from("whatsapp_linked_device_keys")
        .select("key_id,secret_ciphertext,secret_iv,secret_tag")
        .eq("owner_id", ownerId)
        .eq("key_type", String(type))
        .in("key_id", ids);
      if (error) throw new Error("WHATSAPP_SIGNAL_KEY_READ_FAILED");
      const values = {};
      for (const row of data || []) {
        values[row.key_id] = openJson(
          row,
          "secret_ciphertext",
          "secret_iv",
          "secret_tag",
        );
      }
      return values;
    },

    async set(data) {
      for (const [type, records] of Object.entries(data || {})) {
        const operations = [];
        for (const [keyId, value] of Object.entries(records || {})) {
          if (value === null || value === undefined) {
            operations.push(
              db.from("whatsapp_linked_device_keys")
                .delete()
                .eq("owner_id", ownerId)
                .eq("key_type", String(type))
                .eq("key_id", String(keyId)),
            );
          } else {
            const sealed = sealJson(value);
            operations.push(
              db.from("whatsapp_linked_device_keys").upsert({
                owner_id: ownerId,
                key_type: String(type),
                key_id: String(keyId),
                secret_ciphertext: sealed.ciphertext,
                secret_iv: sealed.iv,
                secret_tag: sealed.tag,
                key_version: 1,
                updated_at: new Date().toISOString(),
              }, { onConflict: "owner_id,key_type,key_id" }),
            );
          }
        }
        const results = await Promise.all(operations);
        if (results.some((result) => result.error)) {
          throw new Error("WHATSAPP_SIGNAL_KEY_WRITE_FAILED");
        }
      }
    },

    async clear() {
      const { error } = await db.from("whatsapp_linked_device_keys")
        .delete().eq("owner_id", ownerId);
      if (error) throw new Error("WHATSAPP_SIGNAL_KEY_CLEAR_FAILED");
    },
  };
}

async function saveCreds(db, ownerId, creds, status) {
  const sealed = sealJson(creds);
  const { error } = await db.from("whatsapp_linked_devices").update({
    creds_ciphertext: sealed.ciphertext,
    creds_iv: sealed.iv,
    creds_tag: sealed.tag,
    status,
    updated_at: new Date().toISOString(),
  }).eq("owner_id", ownerId);
  if (error) throw new Error("WHATSAPP_CREDENTIAL_WRITE_FAILED");
}

async function updateDevice(db, ownerId, values) {
  const { error } = await db.from("whatsapp_linked_devices").update({
    ...values,
    updated_at: new Date().toISOString(),
  }).eq("owner_id", ownerId);
  if (error) throw new Error("WHATSAPP_DEVICE_UPDATE_FAILED");
}

async function claimLease(db, ownerId, leaseToken) {
  const { data, error } = await db.rpc("claim_whatsapp_device_lease", {
    p_owner_id: ownerId,
    p_lease_token: leaseToken,
    p_lease_seconds: 60,
  });
  if (error) throw new Error("WHATSAPP_SESSION_LEASE_FAILED");
  if (data !== true) throw new Error("WHATSAPP_SESSION_ALREADY_ACTIVE");
}

async function releaseLease(db, ownerId, leaseToken) {
  try {
    await db.rpc("release_whatsapp_device_lease", {
      p_owner_id: ownerId,
      p_lease_token: leaseToken,
    });
  } catch { /* lease expires automatically if database is unavailable */ }
}

async function appendAudit(db, ownerId, groupJid, action, result, reason) {
  const { error } = await db.from("whatsapp_group_action_logs").insert({
    owner_id: ownerId,
    group_jid: groupJid,
    action,
    result,
    reason: String(reason || "").slice(0, 300),
  });
  if (error) logger.warn({ event: "group_audit_write_failed", action });
}

async function listGroups(sock, db, ownerId) {
  const groupsMap = await sock.groupFetchAllParticipating();
  const { data: allowRows } = await db.from("whatsapp_group_allowlist")
    .select("group_jid,is_allowed")
    .eq("owner_id", ownerId);
  const allowed = new Map((allowRows || []).map((row) => [row.group_jid, row.is_allowed]));
  return Object.values(groupsMap || {}).map((group) => ({
    jid: group.id,
    subject: String(group.subject || "WhatsApp group").slice(0, 180),
    description: String(group.desc || "").slice(0, 500),
    participantsCount: Array.isArray(group.participants) ? group.participants.length : 0,
    announce: group.announce === true,
    restrict: group.restrict === true,
    allowlisted: allowed.get(group.id) === true,
  })).filter((group) => cleanGroupJid(group.jid));
}

function messageText(message) {
  const data = message?.message || {};
  return String(
    data.conversation ||
    data.extendedTextMessage?.text ||
    data.imageMessage?.caption ||
    data.videoMessage?.caption ||
    data.documentMessage?.caption ||
    data.documentWithCaptionMessage?.message?.documentMessage?.caption ||
    data.buttonsResponseMessage?.selectedDisplayText ||
    data.listResponseMessage?.title ||
    ""
  ).slice(0, 4000);
}

async function resolveLiveChat(sock, target, liveChats) {
  const raw = typeof target === "string" ? target.trim() : "";
  if (!raw) return { error: "Taja chat au group unayotaka kusoma.", code: "CHAT_REQUIRED" };
  const direct = normalizeChatJid(raw);
  if (direct) return { jid: direct };
  const known = liveChats.get(raw);
  if (known) return { jid: raw, chat: known };
  let groups = [];
  try {
    groups = Object.values(await sock.groupFetchAllParticipating() || {});
  } catch {
    return { error: "Imeshindikana kupata makundi ya WhatsApp.", code: "GROUP_LIST_FAILED" };
  }
  const exact = groups.filter(group =>
    String(group.subject || "").trim().toLowerCase() === raw.toLowerCase()
  );
  if (exact.length === 1) {
    return { jid: exact[0].id, chat: liveChats.get(exact[0].id), group: exact[0] };
  }
  if (exact.length > 1) {
    return {
      error: "Kuna makundi zaidi ya moja yenye jina hilo. Tumia group JID ili nichague sahihi.",
      code: "AMBIGUOUS_CHAT",
      choices: exact.slice(0, 10).map(group => ({ jid: group.id, subject: group.subject })),
    };
  }
  return {
    error: "Chat haijapatikana kwa jina hilo kwenye chats zinazojulikana. Tumia namba au JID.",
    code: "CHAT_NOT_FOUND",
  };
}

function normalizeChatJid(value) {
  const raw = typeof value === "string" ? value.trim() : "";
  if (/^[0-9]+-[0-9]+@g\.us$/.test(raw)) return raw;
  if (/^[0-9]+@s\.whatsapp\.net$/.test(raw)) return raw;
  if (/^[0-9]+:[0-9]+@s\.whatsapp\.net$/.test(raw)) return raw;
  const digits = raw.replace(/^\+/, "").replace(/\D/g, "");
  if (/^[1-9]\d{7,14}$/.test(digits)) return digits + "@s.whatsapp.net";
  return null;
}

async function handleAccountAction(sock, db, ownerId, message, emergencyStop, liveChats = new Map(), liveContacts = new Map()) {
  const operation = String(message.operation || "");
  const args = message.arguments && typeof message.arguments === "object" &&
    !Array.isArray(message.arguments) ? message.arguments : {};
  const readOnly = new Set([
    "get_profile", "list_groups", "list_chats", "read_chat", "get_messages", "get_contacts",
  ]).has(operation);
  const permitted = new Set([
    "get_profile",
    "list_groups",
    "list_chats",
    "read_chat",
    "get_messages",
    "get_contacts",
    "send_message",
    "edit_message",
    "delete_message",
    "mark_read",
    "update_profile_name",
    "update_profile_status",
    "update_profile_picture",
    "remove_profile_picture",
    "rename_group",
    "update_group_description",
    "add_group_participant",
    "remove_group_participant",
    "chat_mute",
    "chat_unmute",
    "chat_pin",
    "chat_unpin",
  ]);
  if (!permitted.has(operation)) {
    return { ok: false, code: "UNSUPPORTED_ACCOUNT_ACTION", error: "Kitendo hiki cha WhatsApp hakijaunganishwa kwenye ETUZA bado." };
  }
  if (!readOnly && message.confirmed !== true) {
    return { ok: false, code: "CONFIRMATION_REQUIRED", error: "Thibitisha kitendo cha WhatsApp kabla ya kuendelea." };
  }
  if (!readOnly && emergencyStop) {
    return { ok: false, code: "EMERGENCY_STOP", error: "Emergency Stop imewashwa; mabadiliko ya WhatsApp yamezuiwa." };
  }

  try {
    if (operation === "get_profile") {
      const me = sock.user || {};
      let profilePicture = null;
      if (me.id) {
        try { profilePicture = await sock.profilePictureUrl(me.id, "image"); } catch { /* privacy may hide profile images */ }
      }
      let about = null;
      if (me.id) {
        try { about = await sock.fetchStatus(me.id); } catch { /* status may be private */ }
      }
      return {
        ok: true,
        profile: {
          jid: me.id || null,
          name: me.name || null,
          phoneMask: maskJid(me.id),
          about: typeof about === "string" ? about.slice(0, 139) : null,
          profilePictureUrl: profilePicture,
        },
      };
    }

    if (operation === "list_groups") {
      return { ok: true, groups: await listGroups(sock, db, ownerId) };
    }

    if (operation === "list_chats") {
      const groupsMap = await sock.groupFetchAllParticipating();
      const combined = new Map();
      for (const group of Object.values(groupsMap || {})) {
        const jid = String(group.id || "");
        if (!cleanGroupJid(jid)) continue;
        combined.set(jid, {
          peer: jid,
          title: String(group.subject || "WhatsApp group").slice(0, 180),
          isGroup: true,
          participantsCount: Array.isArray(group.participants) ? group.participants.length : 0,
          unreadCount: Number(liveChats.get(jid)?.unreadCount || 0),
          lastMessageAt: liveChats.get(jid)?.lastMessageAt || null,
        });
      }
      for (const [jid, chat] of liveChats.entries()) {
        if (!jid || jid === "status@broadcast") continue;
        combined.set(jid, {
          peer: jid,
          title: String(chat.title || jid).slice(0, 180),
          isGroup: jid.endsWith("@g.us"),
          unreadCount: Number(chat.unreadCount || 0),
          lastMessageAt: chat.lastMessageAt || null,
        });
      }
      return {
        ok: true,
        chats: [...combined.values()].slice(0, 100),
        coverage: "Hii ni orodha ya makundi yanayoonekana na chats zilizojulikana wakati ETUZA live session iko wazi. WhatsApp historical inbox yote haija-synciwa.",
      };
    }

    if (operation === "read_chat" || operation === "get_messages") {
      const resolved = await resolveLiveChat(sock, args.chat || args.peer || args.target, liveChats);
      if (!resolved.jid) return { ok: false, ...resolved };
      const chat = resolved.chat || liveChats.get(resolved.jid);
      return {
        ok: true,
        peer: resolved.jid,
        title: chat?.title || resolved.group?.subject || resolved.jid,
        messages: (chat?.messages || []).slice(-30),
        coverage: chat?.messages?.length
          ? "Ujumbe wa karibuni ulioonekana tangu ETUZA WhatsApp live session ilipounganishwa; si historia yote ya zamani."
          : "Hakuna ujumbe wa chat hii ulioonekana kwenye live session ya sasa. Historia ya zamani haija-synciwa.",
      };
    }

    if (operation === "get_contacts") {
      const query = typeof args.query === "string" ? args.query.trim().toLowerCase() : "";
      const contacts = [...liveContacts.values()]
        .filter(contact => !query ||
          String(contact.name || "").toLowerCase().includes(query) ||
          String(contact.notify || "").toLowerCase().includes(query))
        .slice(0, 100);
      return {
        ok: true,
        contacts,
        coverage: "Hizi ni contacts zilizoonekana kwenye events za WhatsApp live session; full phone address book haija-synciwa.",
      };
    }

    if (operation === "update_profile_name") {
      const name = typeof args.name === "string" ? args.name.trim() : "";
      if (!name || name.length > 25) return { ok: false, error: "Jina la WhatsApp lazima liwe herufi 1 hadi 25." };
      await sock.updateProfileName(name);
      return { ok: true, changed: "profile_name", name };
    }

    if (operation === "update_profile_status") {
      const status = typeof args.status === "string" ? args.status.trim() : "";
      if (status.length > 139) return { ok: false, error: "About ya WhatsApp isizidi herufi 139." };
      await sock.updateProfileStatus(status);
      return { ok: true, changed: "profile_status", status };
    }

    if (operation === "update_profile_picture") {
      const encoded = typeof args.imageBase64 === "string" ? args.imageBase64 : "";
      const mimeType = typeof args.mimeType === "string" ? args.mimeType.toLowerCase() : "";
      if (!["image/jpeg", "image/png", "image/webp"].includes(mimeType) ||
          !encoded || encoded.length > 2800000 ||
          !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
        return { ok: false, code: "INVALID_IMAGE", error: "Tuma picha ya JPG, PNG au WEBP iliyo chini ya 2 MB." };
      }
      const bytes = Buffer.from(encoded, "base64");
      if (!bytes.length || bytes.length > 2 * 1024 * 1024) {
        return { ok: false, code: "INVALID_IMAGE", error: "Picha imezidi 2 MB." };
      }
      const signature =
        (mimeType === "image/png" && bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) ||
        (mimeType === "image/jpeg" && bytes.length > 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) ||
        (mimeType === "image/webp" && bytes.length > 12 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP");
      if (!signature) return { ok: false, code: "INVALID_IMAGE", error: "Muundo halisi wa picha hauendani na MIME type." };
      if (!sock.user?.id) return { ok: false, error: "WhatsApp profile haijatambulika." };
      const processed = await sharp(bytes, { failOn: "error" })
        .rotate()
        .resize(640, 640, { fit: "cover", withoutEnlargement: true })
        .jpeg({ quality: 90 })
        .toBuffer();
      await sock.updateProfilePicture(sock.user.id, processed);
      return { ok: true, changed: "profile_picture" };
    }

    if (operation === "remove_profile_picture") {
      if (!sock.user?.id) return { ok: false, error: "WhatsApp profile haijatambulika." };
      await sock.removeProfilePicture(sock.user.id);
      return { ok: true, changed: "profile_picture_removed" };
    }

    if (operation === "send_message") {
      const jid = normalizeChatJid(args.chat);
      const text = typeof args.message === "string" ? args.message.trim() : "";
      if (!jid || !text || text.length > 4096) {
        return { ok: false, code: "INVALID_MESSAGE", error: "Weka namba/chat sahihi na ujumbe wa herufi 1 hadi 4096." };
      }
      const sent = await sock.sendMessage(jid, { text });
      return { ok: true, sent: true, chat: jid, messageId: sent?.key?.id || null };
    }

    if (operation === "edit_message") {
      const jid = normalizeChatJid(args.chat);
      const messageId = typeof args.messageId === "string" ? args.messageId.trim() : "";
      const text = typeof args.message === "string" ? args.message.trim() : "";
      if (!jid || !messageId || !text || text.length > 4096 || args.fromMe !== true) {
        return { ok: false, code: "INVALID_MESSAGE_EDIT", error: "Hariri ujumbe wako tu; chat, messageId na maandishi mapya vinahitajika." };
      }
      const edited = await sock.sendMessage(jid, {
        text,
        edit: { remoteJid: jid, id: messageId, fromMe: true },
      });
      return { ok: true, edited: true, chat: jid, messageId: edited?.key?.id || messageId };
    }

    if (operation === "delete_message") {
      const jid = normalizeChatJid(args.chat);
      const messageId = typeof args.messageId === "string" ? args.messageId.trim() : "";
      if (!jid || !messageId || args.fromMe !== true) {
        return { ok: false, code: "INVALID_MESSAGE_DELETE", error: "Futa ujumbe uliotumwa na akaunti yako tu; chat na messageId vinahitajika." };
      }
      await sock.sendMessage(jid, {
        delete: { remoteJid: jid, id: messageId, fromMe: true },
      });
      return { ok: true, deletedForEveryone: true, chat: jid, messageId };
    }

    if (operation === "mark_read") {
      const jid = normalizeChatJid(args.chat);
      const messageId = typeof args.messageId === "string" ? args.messageId.trim() : "";
      if (!jid || !messageId) return { ok: false, error: "Chat na messageId vinahitajika." };
      await sock.readMessages([{
        remoteJid: jid,
        id: messageId,
        fromMe: args.fromMe === true,
      }]);
      return { ok: true, markedRead: true, chat: jid, messageId };
    }

    if (operation === "rename_group" || operation === "update_group_description" ||
        operation === "add_group_participant" || operation === "remove_group_participant") {
      const groupJid = cleanGroupJid(args.groupJid);
      if (!groupJid) return { ok: false, error: "Group JID si sahihi." };
      const action = {
        rename_group: "set_subject",
        update_group_description: "set_description",
        add_group_participant: "add_participant",
        remove_group_participant: "remove_participant",
      }[operation];
      const groupResult = await handleGroupAction(sock, db, ownerId, {
        groupJid,
        action,
        value: action === "set_subject" ? args.title : args.description,
        phoneNumber: args.phoneNumber,
        confirmed: message.confirmed === true,
      }, emergencyStop);
      return groupResult;
    }

    if (["chat_mute", "chat_unmute", "chat_pin", "chat_unpin"].includes(operation)) {
      const jid = normalizeChatJid(args.chat);
      if (!jid) return { ok: false, error: "Chat JID au namba si sahihi." };
      const modification = operation === "chat_mute"
        ? { mute: Number(args.durationMs) > 0 ? Math.min(Number(args.durationMs), 604800000) : 604800000 }
        : operation === "chat_unmute"
          ? { mute: null }
          : operation === "chat_pin"
            ? { pin: true }
            : { pin: false };
      await sock.chatModify(modification, jid);
      return { ok: true, changed: operation, chat: jid };
    }

    return { ok: false, code: "UNSUPPORTED_ACCOUNT_ACTION", error: "Kitendo hiki hakijaungwa mkono." };
  } catch (error) {
    logger.warn({ event: "account_action_failed", operation, code: String(error?.message || "unknown").slice(0, 120) });
    return { ok: false, code: "WHATSAPP_ACTION_FAILED", error: "WhatsApp haikuweza kukamilisha kitendo hicho. Kagua ruhusa na ujaribu tena." };
  }
}

async function handleGroupAction(sock, db, ownerId, message, emergencyStop) {
  const groupJid = cleanGroupJid(message.groupJid);
  const action = String(message.action || "");
  const permitted = new Set([
    "add_participant",
    "remove_participant",
    "set_subject",
    "set_description",
    "set_announcement_only",
    "set_info_admins_only",
  ]);
  if (!groupJid || !permitted.has(action)) {
    return { ok: false, error: "Kitendo au group JID si sahihi.", code: "INVALID_ACTION" };
  }
  if (message.confirmed !== true) {
    await appendAudit(db, ownerId, groupJid, action, "denied", "owner_confirmation_required");
    return { ok: false, error: "Idhini ya mmiliki inahitajika.", code: "CONFIRMATION_REQUIRED" };
  }

  const { data: allowRow, error: allowError } = await db.from("whatsapp_group_allowlist")
    .select("is_allowed").eq("owner_id", ownerId).eq("group_jid", groupJid).maybeSingle();
  if (allowError || allowRow?.is_allowed !== true) {
    await appendAudit(db, ownerId, groupJid, action, "denied", "group_not_allowlisted");
    return { ok: false, error: "Kundi hili halijawekwa kwenye allowlist.", code: "GROUP_NOT_ALLOWLISTED" };
  }

  try {
    const metadata = await sock.groupMetadata(groupJid);
    const isAdmin = isOwnAdmin(metadata, sock.user?.id);
    const policyAction = {
      add_participant: GROUP_ACTIONS.ADD_PARTICIPANT,
      remove_participant: GROUP_ACTIONS.REMOVE_PARTICIPANT,
      set_subject: GROUP_ACTIONS.SET_GROUP_NAME,
      set_description: GROUP_ACTIONS.SET_GROUP_DESCRIPTION,
      set_announcement_only: GROUP_ACTIONS.SET_ANNOUNCEMENT_ONLY,
      set_info_admins_only: GROUP_ACTIONS.SET_INFO_EDIT_ADMINS_ONLY,
    }[action];
    const decision = await runGroupActionPolicyGraph(policyAction, createPolicyContext({
      mockMode: false,
      emergencyStop,
      ownerApproval: message.confirmed === true,
      groupAllowlisted: true,
      botIsAdmin: isAdmin,
    }));
    if (decision.status !== "ready_after_owner_approval") {
      const reason = decision.reason || "policy_denied";
      await appendAudit(db, ownerId, groupJid, action, "denied", reason);
      return {
        ok: false,
        error: emergencyStop
          ? "Emergency Stop imewashwa; vitendo vya kundi vimezuiwa."
          : !isAdmin
            ? "Akaunti iliyounganishwa si admin wa kundi hili."
            : decision.status === "approval_required"
              ? "Idhini ya mmiliki inahitajika."
              : "Sera ya usalama haijaruhusu kitendo hiki.",
        code: emergencyStop ? "EMERGENCY_STOP" : !isAdmin ? "GROUP_ADMIN_REQUIRED" : decision.status === "approval_required" ? "CONFIRMATION_REQUIRED" : "POLICY_DENIED",
      };
    }

    let result;
    if (action === "set_subject") {
      const subject = typeof message.value === "string" ? message.value.trim() : "";
      if (!subject || subject.length > 25) return { ok: false, error: "Jina la kundi lazima liwe herufi 1 hadi 25." };
      await sock.groupUpdateSubject(groupJid, subject);
      result = { changed: "subject" };
    } else if (action === "set_description") {
      const description = typeof message.value === "string" ? message.value.trim() : "";
      if (description.length > 500) return { ok: false, error: "Maelezo ya kundi yamezidi herufi 500." };
      await sock.groupUpdateDescription(groupJid, description);
      result = { changed: "description" };
    } else if (action === "set_announcement_only") {
      if (typeof message.enabled !== "boolean") return { ok: false, error: "Thibitisha hali ya admins-only." };
      await sock.groupSettingUpdate(groupJid, message.enabled ? "announcement" : "not_announcement");
      result = { changed: "announcement", enabled: message.enabled };
    } else if (action === "set_info_admins_only") {
      if (typeof message.enabled !== "boolean") return { ok: false, error: "Thibitisha hali ya admins-only ya settings." };
      await sock.groupSettingUpdate(groupJid, message.enabled ? "locked" : "unlocked");
      result = { changed: "group_settings", enabled: message.enabled };
    } else {
      const participantJid = normalizeParticipant(message.phoneNumber);
      if (!participantJid) return { ok: false, error: "Weka namba sahihi ya simu yenye country code." };
      const participantExists = (metadata.participants || []).some((participant) => {
        const ids = [participant.id, participant.phoneNumber].filter(Boolean).map(String);
        return ids.some((id) => id.split("@")[0].split(":")[0] === participantJid.split("@")[0]);
      });
      if (action === "remove_participant" && !participantExists) {
        return { ok: false, error: "Mtu huyo si mwanachama wa kundi hili." };
      }
      if (action === "add_participant" && participantExists) {
        return { ok: false, error: "Mtu huyo tayari yupo kwenye kundi." };
      }
      const updated = await sock.groupParticipantsUpdate(
        groupJid,
        [participantJid],
        action === "add_participant" ? "add" : "remove",
      );
      const memberResult = Array.isArray(updated) ? updated[0] : null;
      const status = String(memberResult?.status || "");
      if (status !== "200") {
        const privacyBlocked = status === "403" || /privacy|not-authorized|not authorized/i.test(String(memberResult?.content || ""));
        const reason = privacyBlocked ? "participant_privacy_restricted" : "whatsapp_rejected_participant_change";
        await appendAudit(db, ownerId, groupJid, action, "partial", reason);
        return {
          ok: false,
          partial: true,
          code: privacyBlocked ? "PRIVACY_RESTRICTED" : "WHATSAPP_REJECTED",
          error: privacyBlocked
            ? "WhatsApp privacy settings haziruhusu kuongeza mtu huyu. Mtu huyo amerukwa; hakuna invite link itakayotumwa."
            : "WhatsApp haikukubali mabadiliko ya mwanachama huyu.",
        };
      }
      result = { changed: action, count: 1 };
    }

    await appendAudit(db, ownerId, groupJid, action, "succeeded", "owner_approved_and_group_admin_verified");
    return { ok: true, result };
  } catch (error) {
    await appendAudit(db, ownerId, groupJid, action, "failed", "whatsapp_operation_failed");
    return { ok: false, error: "WhatsApp imeshindwa kutekeleza kitendo hiki. Angalia logs na ruhusa za kundi.", code: "WHATSAPP_ACTION_FAILED" };
  }
}

export async function runWhatsAppLinkedDeviceSession(ws, user) {
  const ownerId = user.id;
  const leaseToken = randomBytes(16).toString("hex");
  let db;
  let sock;
  let heartbeat;
  let closing = false;
  let deviceStatus = "pairing";
  let emergencyStop = false;
  let leaseClaimed = false;
  const liveChats = new Map();
  const liveContacts = new Map();
  const current = {
    ws,
    sock: null,
    db: null,
    emergencyStop: false,
    liveChats,
    liveContacts,
  };
  const existing = activeOwners.get(ownerId);
  if (existing && existing.ws.readyState === 1) {
    safeSend(ws, { type: "error", code: "SESSION_ALREADY_ACTIVE", message: "WhatsApp session tayari ina connection hai. Subiri au kata connection ya zamani." });
    ws.close(1013, "session already active");
    return;
  }
  activeOwners.set(ownerId, current);

  const cleanup = async (reason = "socket_closed") => {
    if (closing) return;
    closing = true;
    if (heartbeat) clearInterval(heartbeat);
    if (sock) {
      try { sock.end(new Error("ETUZA WebSocket closed")); } catch { /* socket already closed */ }
    }
    if (db && leaseClaimed) {
      if (deviceStatus !== "logged_out") {
        await updateDevice(db, ownerId, { status: "disconnected", disconnect_reason: String(reason).slice(0, 120) }).catch(() => {});
      }
      await releaseLease(db, ownerId, leaseToken);
    }
    if (activeOwners.get(ownerId) === current) activeOwners.delete(ownerId);
  };

  ws.on("close", () => { void cleanup("client_disconnected"); });
  ws.on("error", () => { void cleanup("websocket_error"); });

  try {
    db = serviceClient();
    current.db = db;
    await claimLease(db, ownerId, leaseToken);
    leaseClaimed = true;
    const row = await ensureDeviceRow(db, ownerId);
    emergencyStop = row.emergency_stop === true;
    current.emergencyStop = emergencyStop;
    let creds = row.creds_ciphertext
      ? openJson(row, "creds_ciphertext", "creds_iv", "creds_tag")
      : initAuthCreds();
    const keys = makeSignalKeyStore(db, ownerId);
    const auth = {
      creds,
      keys: makeCacheableSignalKeyStore(keys, logger),
    };
    if (!row.creds_ciphertext) await saveCreds(db, ownerId, creds, "pairing");

    safeSend(ws, {
      type: "status",
      status: row.status === "connected" && row.creds_ciphertext ? "reconnecting" : "pairing",
      phoneMask: row.phone_mask || null,
      reconnectAfterSeconds: 240,
      message: "Fungua WhatsApp > Linked Devices > Link a Device kisha scan QR inayoonekana hapa.",
    });

    sock = makeWASocket({
      auth,
      logger,
      browser: Browsers.ubuntu("Chrome"),
      printQRInTerminal: false,
      syncFullHistory: false,
      markOnlineOnConnect: false,
      generateHighQualityLinkPreview: false,
      getMessage: async () => undefined,
    });
    current.sock = sock;

    let credentialSaveChain = Promise.resolve();
    const queueCredentialSave = (status = deviceStatus) => {
      credentialSaveChain = credentialSaveChain
        .catch(() => {})
        .then(() => saveCreds(db, ownerId, creds, status))
        .catch(() => {
          safeSend(ws, { type: "error", code: "CREDENTIAL_SAVE_FAILED", message: "Imeshindikana kuhifadhi WhatsApp authentication state kwa usalama." });
        });
      return credentialSaveChain;
    };

    sock.ev.on("creds.update", () => {
      void queueCredentialSave();
    });

    sock.ev.on("connection.update", async (update) => {
      if (closing) return;
      if (update.qr) {
        deviceStatus = "pairing";
        await updateDevice(db, ownerId, { status: "pairing", disconnect_reason: null }).catch(() => {});
        safeSend(ws, { type: "qr", qr: update.qr, message: "Scan QR hii kupitia WhatsApp Linked Devices. Usitume QR kwa mtu mwingine." });
      }
      if (update.connection === "connecting") {
        safeSend(ws, { type: "status", status: "connecting" });
      }
      if (update.connection === "open") {
        deviceStatus = "connected";
        const userJid = sock.user?.id || null;
        await updateDevice(db, ownerId, {
          status: "connected",
          user_jid: userJid,
          phone_mask: maskJid(userJid),
          last_connected_at: new Date().toISOString(),
          last_seen_at: new Date().toISOString(),
          disconnect_reason: null,
        });
        await queueCredentialSave("connected");
        safeSend(ws, {
          type: "status",
          status: "connected",
          phoneMask: maskJid(userJid),
          userJid,
          reconnectAfterSeconds: 240,
          message: "WhatsApp Linked Device imeunganishwa.",
        });
      }
      if (update.connection === "close") {
        const statusCode = update.lastDisconnect?.error?.output?.statusCode;
        const loggedOut = statusCode === DisconnectReason.loggedOut;
        deviceStatus = loggedOut ? "logged_out" : "disconnected";
        if (loggedOut) {
          await credentialSaveChain.catch(() => {});
          await keys.clear().catch(() => {});
          await updateDevice(db, ownerId, {
            status: "logged_out",
            creds_ciphertext: null,
            creds_iv: null,
            creds_tag: null,
            user_jid: null,
            phone_mask: null,
            disconnect_reason: "whatsapp_logged_out",
          }).catch(() => {});
        } else {
          await updateDevice(db, ownerId, {
            status: "disconnected",
            disconnect_reason: "whatsapp_connection_closed",
          }).catch(() => {});
        }
        safeSend(ws, {
          type: "status",
          status: deviceStatus,
          relinkRequired: loggedOut,
          message: loggedOut
            ? "WhatsApp imekatisha Linked Device. Scan QR mpya ili kuunganisha tena."
            : "Connection imekatika. ETUZA itajaribu kuunganisha tena kwa session iliyohifadhiwa.",
        });
        ws.close(1012, "whatsapp connection closed");
      }
    });

    // Bounded live-only cache. It never writes message text or media to Supabase.
    sock.ev.on("chats.upsert", (chats) => {
      for (const item of (chats || []).slice(0, 100)) {
        const peer = String(item?.id || "");
        if (!peer || peer === "status@broadcast") continue;
        const old = liveChats.get(peer) || { peer, messages: [] };
        liveChats.set(peer, {
          ...old,
          peer,
          title: String(item?.name || old.title || peer).slice(0, 180),
          unreadCount: Number(item?.unreadCount ?? old.unreadCount ?? 0),
          archived: item?.archived === true,
          pinned: Number(item?.pin || 0) > 0,
          muteEndTime: Number(item?.muteEndTime || 0),
          isGroup: peer.endsWith("@g.us"),
        });
      }
      while (liveChats.size > 100) liveChats.delete(liveChats.keys().next().value);
    });
    sock.ev.on("chats.update", (chats) => {
      for (const item of (chats || []).slice(0, 100)) {
        const peer = String(item?.id || "");
        if (!peer || peer === "status@broadcast") continue;
        const old = liveChats.get(peer) || { peer, messages: [] };
        liveChats.set(peer, {
          ...old,
          ...item,
          peer,
          title: String(item?.name || old.title || peer).slice(0, 180),
          isGroup: peer.endsWith("@g.us"),
        });
      }
      while (liveChats.size > 100) liveChats.delete(liveChats.keys().next().value);
    });
    sock.ev.on("messages.upsert", (payload) => {
      for (const item of (payload?.messages || []).slice(-30)) {
        const peer = String(item?.key?.remoteJid || "");
        if (!peer || peer === "status@broadcast") continue;
        const fromMe = item?.key?.fromMe === true;
        const hasMedia = Boolean(item?.message?.imageMessage || item?.message?.videoMessage ||
          item?.message?.audioMessage || item?.message?.documentMessage);
        const bodyText = messageText(item) || (hasMedia ? "[Media attachment]" : "");
        if (!bodyText) continue;
        const timestamp = Number(item?.messageTimestamp || 0) * 1000 || Date.now();
        const old = liveChats.get(peer) || {
          peer,
          title: String(item?.pushName || peer).slice(0, 180),
          isGroup: peer.endsWith("@g.us"),
          messages: [],
        };
        const messageRecord = {
          id: String(item?.key?.id || ""),
          text: bodyText.slice(0, 1800),
          sender: fromMe ? "you" : String(item?.pushName || maskJid(item?.key?.participant || peer)).slice(0, 100),
          pushName: String(item?.pushName || "").slice(0, 100),
          fromMe,
          timestamp,
          hasMedia,
        };
        old.messages = [...(old.messages || []), messageRecord].slice(-30);
        old.lastMessageAt = timestamp;
        liveChats.delete(peer);
        liveChats.set(peer, old);
        safeSend(ws, {
          type: "message.event",
          platform: "whatsapp",
          direction: fromMe ? "outgoing" : "incoming",
          peer,
          messageId: messageRecord.id,
          sender: messageRecord.sender,
          pushName: messageRecord.pushName,
          text: messageRecord.text,
          timestamp,
          hasMedia,
          isGroup: peer.endsWith("@g.us"),
        });
      }
      while (liveChats.size > 100) liveChats.delete(liveChats.keys().next().value);
    });
    sock.ev.on("contacts.upsert", (contacts) => {
      for (const item of (contacts || []).slice(0, 50)) {
        const id = String(item?.id || "");
        if (!id) continue;
        liveContacts.set(id, {
          id,
          name: String(item?.name || item?.notify || "").slice(0, 120),
          notify: String(item?.notify || "").slice(0, 120),
        });
      }
      while (liveContacts.size > 200) liveContacts.delete(liveContacts.keys().next().value);
    });

    sock.ev.on("group-participants.update", (event) => {
      safeSend(ws, {
        type: "group.event",
        event: "participants",
        groupJid: event.id,
        action: event.action,
        participants: (event.participants || []).map(String),
      });
    });

    sock.ev.on("groups.update", (events) => {
      for (const event of events || []) {
        safeSend(ws, {
          type: "group.event",
          event: "updated",
          groupJid: event.id,
          subject: event.subject || null,
          announce: event.announce,
          restrict: event.restrict,
        });
      }
    });

    heartbeat = setInterval(async () => {
      const { data, error } = await db.rpc("renew_whatsapp_device_lease", {
        p_owner_id: ownerId,
        p_lease_token: leaseToken,
        p_lease_seconds: 60,
      });
      if (error || data !== true) {
        safeSend(ws, { type: "error", code: "SESSION_LEASE_LOST", message: "Session control imeisha. Inaunganisha upya." });
        await cleanup("lease_lost");
        ws.close(1013, "session lease lost");
        return;
      }
      safeSend(ws, {
        type: "heartbeat",
        timestamp: new Date().toISOString(),
        status: deviceStatus,
      });
    }, 20000);

    ws.on("message", (raw) => {
      void (async () => {
        let message;
        try { message = JSON.parse(raw.toString()); } catch {
          safeSend(ws, { type: "error", code: "INVALID_JSON", message: "Ombi la WebSocket si JSON sahihi." });
          return;
        }
        if (!message || typeof message !== "object" || Array.isArray(message)) return;
        const requestId = typeof message.requestId === "string" ? message.requestId.slice(0, 80) : null;

        if (message.type === "ping") {
          safeSend(ws, { type: "pong", requestId });
          return;
        }
        if (message.type === "reconnect") {
          safeSend(ws, { type: "status", status: "reconnecting", message: "Inaunganisha session upya." });
          await cleanup("planned_reconnect");
          ws.close(1012, "planned reconnect");
          return;
        }
        if (message.type === "disconnect") {
          await cleanup("user_disconnected");
          safeSend(ws, { type: "status", status: "disconnected", message: "Connection imesitishwa; session imehifadhiwa kwa reconnect." });
          ws.close(1000, "user disconnected");
          return;
        }
        if (message.type === "unlink") {
          if (message.confirmed !== true) {
            safeSend(ws, { type: "error", code: "CONFIRMATION_REQUIRED", requestId, message: "Thibitisha kuondoa kabisa WhatsApp Linked Device." });
            return;
          }
          try {
            await sock.logout();
            await keys.clear();
            await updateDevice(db, ownerId, {
              status: "logged_out", creds_ciphertext: null, creds_iv: null, creds_tag: null,
              user_jid: null, phone_mask: null, disconnect_reason: "owner_unlinked_device",
            });
            deviceStatus = "logged_out";
            safeSend(ws, { type: "status", status: "logged_out", relinkRequired: true });
          } catch {
            safeSend(ws, { type: "error", code: "UNLINK_FAILED", requestId, message: "Imeshindikana ku-unlink WhatsApp device. Jaribu tena." });
          } finally {
            await cleanup("owner_unlinked_device");
            ws.close(1000, "device unlinked");
          }
          return;
        }
        if (message.type === "emergency_stop") {
          emergencyStop = message.enabled !== false;
          current.emergencyStop = emergencyStop;
          const { error } = await db.from("whatsapp_linked_devices")
            .update({ emergency_stop: emergencyStop, updated_at: new Date().toISOString() })
            .eq("owner_id", ownerId);
          if (error) {
            safeSend(ws, { type: "error", code: "EMERGENCY_STOP_SAVE_FAILED", requestId, message: "Imeshindikana kuhifadhi Emergency Stop." });
          } else {
            safeSend(ws, { type: "emergency_stop.result", requestId, enabled: emergencyStop });
          }
          return;
        }
        if (message.type === "account.action") {
          const result = await handleAccountAction(
            sock, db, ownerId, message, emergencyStop, liveChats, liveContacts,
          );
          safeSend(ws, { type: "account.action.result", requestId, ...result });
          return;
        }
        if (message.type === "groups.list") {
          try {
            const groups = await listGroups(sock, db, ownerId);
            safeSend(ws, { type: "groups.list.result", requestId, groups });
          } catch {
            safeSend(ws, { type: "error", code: "GROUP_LIST_FAILED", requestId, message: "Imeshindikana kupata makundi ya WhatsApp." });
          }
          return;
        }
        if (message.type === "group.allowlist") {
          const groupJid = cleanGroupJid(message.groupJid);
          const isAllowed = message.allowed === true;
          if (!groupJid) {
            safeSend(ws, { type: "error", code: "INVALID_GROUP", requestId, message: "Group JID si sahihi." });
            return;
          }
          try {
            const groupsMap = await sock.groupFetchAllParticipating();
            const group = groupsMap?.[groupJid];
            if (!group) {
              safeSend(ws, { type: "error", code: "NOT_A_MEMBER", requestId, message: "Akaunti yako si mwanachama wa kundi hili." });
              return;
            }
            const { error } = await db.from("whatsapp_group_allowlist").upsert({
              owner_id: ownerId,
              group_jid: groupJid,
              subject: String(group.subject || "").slice(0, 180),
              is_allowed: isAllowed,
              updated_at: new Date().toISOString(),
            }, { onConflict: "owner_id,group_jid" });
            if (error) throw error;
            safeSend(ws, { type: "group.allowlist.result", requestId, groupJid, allowed: isAllowed });
          } catch {
            safeSend(ws, { type: "error", code: "ALLOWLIST_SAVE_FAILED", requestId, message: "Imeshindikana kuhifadhi ruhusa ya kundi." });
          }
          return;
        }
        if (message.type === "group.action") {
          const result = await handleGroupAction(sock, db, ownerId, message, emergencyStop);
          safeSend(ws, { type: "group.action.result", requestId, ...result });
          return;
        }
        safeSend(ws, { type: "error", code: "UNKNOWN_ACTION", requestId, message: "Aina ya WhatsApp action haijulikani." });
      })().catch(() => {
        safeSend(ws, { type: "error", code: "REQUEST_FAILED", message: "Ombi la WhatsApp limeshindwa." });
      });
    });
  } catch (error) {
    const code = error?.message === "WHATSAPP_SESSION_ALREADY_ACTIVE"
      ? "SESSION_ALREADY_ACTIVE"
      : error?.message === "WHATSAPP_ENCRYPTION_KEY_NOT_CONFIGURED"
        ? "WHATSAPP_ENCRYPTION_NOT_CONFIGURED"
        : "WHATSAPP_SESSION_START_FAILED";
    safeSend(ws, {
      type: "error",
      code,
      message: code === "SESSION_ALREADY_ACTIVE"
        ? "WhatsApp connection nyingine bado inatumia session hii. Subiri iishe kisha ujaribu tena."
        : code === "WHATSAPP_ENCRYPTION_NOT_CONFIGURED"
          ? "WhatsApp encryption key haijawekwa kwenye Vercel server."
          : "Imeshindikana kuanzisha WhatsApp Linked Device. Angalia Vercel logs.",
    });
    await cleanup("startup_failed");
    ws.close(1011, "session startup failed");
  }
}


class LocalWhatsAppActionSocket extends EventEmitter {
  constructor() {
    super();
    this.readyState = 1;
    this.sent = [];
    this.waiters = [];
  }

  send(raw) {
    let payload;
    try { payload = JSON.parse(String(raw)); } catch { return; }
    this.sent.push(payload);
    for (const waiter of [...this.waiters]) {
      if (waiter.predicate(payload)) {
        this.waiters = this.waiters.filter((item) => item !== waiter);
        waiter.resolve(payload);
      }
    }
  }

  waitFor(predicate, timeoutMs = 30000) {
    const existing = this.sent.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve, reject };
      this.waiters.push(waiter);
      const timeout = setTimeout(() => {
        this.waiters = this.waiters.filter((item) => item !== waiter);
        reject(new Error("WHATSAPP_ACTION_TIMEOUT"));
      }, timeoutMs);
      waiter.resolve = (value) => {
        clearTimeout(timeout);
        resolve(value);
      };
    });
  }

  close(code = 1000, reason = "closed") {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit("close", code, Buffer.from(String(reason)));
  }

  terminate() {
    this.close(1000, "terminated");
  }
}

/** Runs one allowlisted WhatsApp account action using the saved linked-device session. */
export async function runWhatsAppAccountAction(user, operation, args = {}, confirmed = false) {
  if (!user?.id) return { ok: false, status: 401, error: "ETUZA user session is required." };
  if (typeof operation !== "string" || operation.length > 60) {
    return { ok: false, status: 400, error: "WhatsApp operation is invalid." };
  }
  const active = activeOwners.get(user.id);
  if (active && active.ws?.readyState === 1 && active.sock && active.db) {
    const direct = await handleAccountAction(
      active.sock,
      active.db,
      user.id,
      { operation, arguments: args, confirmed: confirmed === true },
      active.emergencyStop === true,
      active.liveChats || new Map(),
      active.liveContacts || new Map(),
    );
    return { status: direct.ok ? 200 : 409, ...direct };
  }

  const socket = new LocalWhatsAppActionSocket();
  const sessionPromise = runWhatsAppLinkedDeviceSession(socket, user);
  try {
    const connected = await socket.waitFor(
      (event) => event.type === "status" && event.status === "connected" ||
        event.type === "error",
      35000,
    );
    if (connected.type === "error") {
      return { ok: false, status: 409, code: connected.code, error: connected.message };
    }
    const resultPromise = socket.waitFor(
      (event) => event.type === "account.action.result" || event.type === "error",
      25000,
    );
    socket.emit("message", Buffer.from(JSON.stringify({
      type: "account.action",
      operation,
      arguments: args,
      confirmed: confirmed === true,
      requestId: "http-" + randomBytes(8).toString("hex"),
    })));
    const result = await resultPromise;
    if (result.type === "error") {
      return { ok: false, status: 502, code: result.code, error: result.message };
    }
    return { status: result.ok ? 200 : 409, ...result };
  } catch (error) {
    return {
      ok: false,
      status: 502,
      code: String(error?.message || "WHATSAPP_ACTION_FAILED").slice(0, 120),
      error: "WhatsApp session haikukamilisha ombi. Unganisha tena kisha ujaribu.",
    };
  } finally {
    try {
      socket.emit("message", Buffer.from(JSON.stringify({ type: "disconnect" })));
      await new Promise((resolve) => setTimeout(resolve, 150));
      socket.close(1000, "one-shot action complete");
    } catch { /* cleanup */ }
    await Promise.race([
      sessionPromise.catch(() => {}),
      new Promise((resolve) => setTimeout(resolve, 1000)),
    ]);
  }
}
