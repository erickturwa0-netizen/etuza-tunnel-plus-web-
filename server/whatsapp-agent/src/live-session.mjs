import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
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

async function resolveAccountPeer(sock, db, ownerId, args) {
  const groupJid = cleanGroupJid(args.group_jid);
  const groupName = typeof args.group_name === "string" ? args.group_name.trim() : "";
  if (groupJid || groupName) {
    const groupsMap = await sock.groupFetchAllParticipating();
    const groups = Object.values(groupsMap || {});
    const matches = groups.filter((group) => {
      if (groupJid) return group.id === groupJid;
      return String(group.subject || "").trim().toLowerCase() === groupName.toLowerCase();
    });
    if (matches.length !== 1) {
      return {
        error: matches.length > 1
          ? "Majina ya makundi yanalingana zaidi ya moja. Tumia group JID au chagua group kwa jina kamili."
          : "Kundi halikupatikana kwenye akaunti hii.",
        code: matches.length > 1 ? "AMBIGUOUS_GROUP" : "GROUP_NOT_FOUND",
        choices: matches.map((group) => ({
          jid: group.id,
          subject: String(group.subject || "").slice(0, 180),
        })),
      };
    }
    const group = matches[0];
    const { data: allowRow, error } = await db.from("whatsapp_group_allowlist")
      .select("is_allowed")
      .eq("owner_id", ownerId)
      .eq("group_jid", group.id)
      .maybeSingle();
    if (error || allowRow?.is_allowed !== true) {
      return {
        error: "Kundi hili halijawekwa kwenye allowlist. Ongeza kwenye allowlist kwanza.",
        code: "GROUP_NOT_ALLOWLISTED",
        group: { jid: group.id, subject: String(group.subject || "").slice(0, 180) },
      };
    }
    return { jid: group.id, isGroup: true, group };
  }

  const raw = typeof args.peer === "string" ? args.peer.trim() : "";
  const digits = raw.replace(/^\+/, "").replace(/\D/g, "");
  if (!/^[1-9]\d{7,14}$/.test(digits)) {
    return { error: "Weka namba moja yenye country code, mfano +2557XXXXXXXX, au jina kamili la kundi.", code: "INVALID_PEER" };
  }
  const matches = await sock.onWhatsApp(digits);
  const found = Array.isArray(matches) ? matches.find((item) => item?.exists && item?.jid) : null;
  if (!found?.jid) {
    return { error: "Namba hii haijathibitishwa kuwa na akaunti ya WhatsApp. Hakuna ujumbe uliotumwa.", code: "WHATSAPP_PEER_NOT_FOUND" };
  }
  return { jid: found.jid, isGroup: false };
}

async function handleAccountAction(sock, db, ownerId, message, emergencyStop, liveChats, liveContacts) {
  const action = String(message.action || "");
  const readOnly = new Set([
    "get_profile", "list_chats", "read_chat", "get_contacts", "list_groups",
    "list_participants",
  ]);
  const permitted = new Set([
    "get_profile", "list_chats", "read_chat", "get_contacts", "list_groups",
    "list_participants", "send_message", "send_image", "update_chat_photo",
    "update_profile_name", "update_profile_status",
    "update_profile_photo", "remove_profile_photo",
    "set_group_title", "set_group_description",
    "set_announcement_only", "set_info_admins_only",
    "add_participant", "remove_participant",
    "block_user", "unblock_user",
  ]);
  if (!permitted.has(action)) {
    return { ok: false, code: "UNSUPPORTED_ACCOUNT_ACTION", error: "WhatsApp account action hii haijaungwa mkono." };
  }
  if (!readOnly.has(action) && message.confirmed !== true) {
    return { ok: false, code: "CONFIRMATION_REQUIRED", error: "Thibitisha kitendo hiki cha WhatsApp kwanza." };
  }
  if (emergencyStop && !readOnly.has(action)) {
    return { ok: false, code: "EMERGENCY_STOP", error: "Emergency Stop imewashwa; account changes na ujumbe vimezuiwa." };
  }

  if (action === "list_chats") {
    const groups = await sock.groupFetchAllParticipating();
    const groupItems = Object.values(groups || {}).map((group) => ({
      peer: String(group.id || ""),
      title: String(group.subject || "WhatsApp group").slice(0, 120),
      isGroup: true,
      participantsCount: Array.isArray(group.participants) ? group.participants.length : 0,
    }));
    const liveItems = [...liveChats.values()].map((chat) => ({
      peer: chat.peer,
      title: String(chat.title || chat.peer).slice(0, 120),
      isGroup: chat.isGroup === true,
      lastMessageAt: chat.lastMessageAt || null,
    }));
    const combined = new Map();
    for (const chat of [...groupItems, ...liveItems]) {
      if (chat.peer) combined.set(chat.peer, { ...(combined.get(chat.peer) || {}), ...chat });
    }
    return {
      ok: true,
      chats: [...combined.values()].slice(0, 100),
      coverage: "Live and currently-known chats only; this client does not sync full historical WhatsApp inbox.",
    };
  }
  if (action === "read_chat") {
    const resolved = await resolveAccountPeer(sock, db, ownerId, message);
    if (!resolved.jid) return { ok: false, ...resolved };
    const chat = liveChats.get(resolved.jid);
    return {
      ok: true,
      peer: resolved.jid,
      title: chat?.title || resolved.group?.subject || resolved.jid,
      messages: (chat?.messages || []).slice(-30),
      coverage: chat
        ? "Recent messages received while this ETUZA live session was connected."
        : "No messages have been observed in this live session yet. Historical sync is not enabled.",
    };
  }
  if (action === "get_contacts") {
    const query = typeof message.query === "string" ? message.query.trim().toLowerCase() : "";
    const contacts = [...liveContacts.values()]
      .filter((item) => !query || String(item.name || "").toLowerCase().includes(query))
      .slice(0, 100);
    return {
      ok: true,
      contacts,
      coverage: "Contacts observed from live WhatsApp events only; full address-book sync is not enabled.",
    };
  }
  if (action === "list_participants") {
    const resolved = await resolveAccountPeer(sock, db, ownerId, message);
    if (!resolved.jid || !resolved.isGroup) {
      return { ok: false, code: "GROUP_REQUIRED", error: "Chagua group moja iliyo kwenye allowlist." };
    }
    const metadata = await sock.groupMetadata(resolved.jid);
    const participants = (metadata?.participants || []).slice(0, 100).map((participant) => ({
      id: maskJid(participant.id),
      isAdmin: participant.admin === "admin" || participant.admin === "superadmin",
      isSuperAdmin: participant.admin === "superadmin",
    }));
    return {
      ok: true,
      peer: resolved.jid,
      title: String(metadata?.subject || resolved.group?.subject || "WhatsApp group").slice(0, 180),
      participants,
    };
  }

  if (action === "get_profile") {
    return {
      ok: true,
      profile: {
        name: String(sock.user?.name || "").slice(0, 80),
        id: sock.user?.id ? maskJid(sock.user.id) : null,
        platform: "whatsapp_linked_device",
      },
    };
  }
  if (action === "list_groups") {
    const groups = await listGroups(sock, db, ownerId);
    return { ok: true, groups };
  }
  if (action === "update_profile_name") {
    const value = typeof message.value === "string" ? message.value.trim() : "";
    if (!value || value.length > 25) return { ok: false, code: "INVALID_PROFILE_NAME", error: "Jina la WhatsApp lazima liwe herufi 1 hadi 25." };
    await sock.updateProfileName(value);
    return { ok: true, updated: "profile_name", value };
  }
  if (action === "update_profile_status") {
    const value = typeof message.value === "string" ? message.value.trim() : "";
    if (value.length > 139) return { ok: false, code: "INVALID_PROFILE_STATUS", error: "WhatsApp status/About imezidi herufi 139." };
    await sock.updateProfileStatus(value);
    return { ok: true, updated: "profile_status", value };
  }
  if (action === "update_profile_photo") {
    const encoded = typeof message.imageData === "string" ? message.imageData : "";
    const mime = typeof message.imageMimeType === "string" ? message.imageMimeType.toLowerCase() : "";
    if (!["image/jpeg", "image/png", "image/webp"].includes(mime) ||
        !encoded || encoded.length > 2800000 ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
      return { ok: false, code: "INVALID_PROFILE_IMAGE", error: "Ambatisha JPG, PNG au WEBP isiyozidi 2 MB." };
    }
    const bytes = Buffer.from(encoded, "base64");
    if (!bytes.length || bytes.length > 2 * 1024 * 1024) {
      return { ok: false, code: "PROFILE_IMAGE_TOO_LARGE", error: "Picha imezidi 2 MB." };
    }
    const image = await sharp(bytes, { limitInputPixels: 20_000_000 })
      .rotate()
      .resize(640, 640, { fit: "cover", position: "centre" })
      .webp({ quality: 88 })
      .toBuffer();
    await sock.updateProfilePicture(sock.user.id, { url: image });
    return { ok: true, updated: "profile_photo" };
  }
  if (action === "remove_profile_photo") {
    await sock.removeProfilePicture(sock.user.id);
    return { ok: true, updated: "profile_photo_removed" };
  }

  if (["set_group_title", "set_group_description", "set_announcement_only",
      "set_info_admins_only", "add_participant", "remove_participant"].includes(action)) {
    const resolved = await resolveAccountPeer(sock, db, ownerId, message);
    if (!resolved.jid) return { ok: false, ...resolved };
    const map = {
      set_group_title: "set_subject",
      set_group_description: "set_description",
      set_announcement_only: "set_announcement_only",
      set_info_admins_only: "set_info_admins_only",
      add_participant: "add_participant",
      remove_participant: "remove_participant",
    };
    return handleGroupAction(sock, db, ownerId, {
      ...message,
      groupJid: resolved.jid,
      action: map[action],
      phoneNumber: message.phone_number || message.phoneNumber,
    }, emergencyStop);
  }

  if (action === "send_image") {
    const caption = typeof message.caption === "string" ? message.caption.trim().slice(0, 1024) : "";
    const encoded = typeof message.imageData === "string" ? message.imageData : "";
    const mime = typeof message.imageMimeType === "string" ? message.imageMimeType.toLowerCase() : "";
    if (!["image/jpeg", "image/png", "image/webp"].includes(mime) ||
        !encoded || encoded.length > 2800000 ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
      return { ok: false, code: "INVALID_IMAGE", error: "Ambatisha JPG, PNG au WEBP isiyozidi 2 MB." };
    }
    const bytes = Buffer.from(encoded, "base64");
    if (!bytes.length || bytes.length > 2 * 1024 * 1024) {
      return { ok: false, code: "IMAGE_TOO_LARGE", error: "Picha imezidi 2 MB." };
    }
    const valid = (mime === "image/png" && bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) ||
      (mime === "image/jpeg" && bytes.length > 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) ||
      (mime === "image/webp" && bytes.length > 12 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP");
    if (!valid) return { ok: false, code: "INVALID_IMAGE_SIGNATURE", error: "Picha ina muundo usiolingana na aina yake." };
    const resolved = await resolveAccountPeer(sock, db, ownerId, message);
    if (!resolved.jid) return { ok: false, ...resolved };
    const image = await sharp(bytes, { limitInputPixels: 20_000_000 })
      .rotate()
      .resize(1600, 1600, { fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: 86 })
      .toBuffer();
    await sock.sendMessage(resolved.jid, {
      image,
      mimetype: "image/jpeg",
      ...(caption ? { caption } : {}),
    });
    const cached = liveChats.get(resolved.jid) || {
      peer: resolved.jid,
      title: resolved.group ? String(resolved.group.subject || resolved.jid) : maskJid(resolved.jid),
      isGroup: resolved.isGroup,
      messages: [],
    };
    cached.messages.push({
      id: null,
      text: caption || "[Image sent]",
      sender: "you",
      fromMe: true,
      timestamp: Date.now(),
      media: "image",
    });
    if (cached.messages.length > 30) cached.messages.splice(0, cached.messages.length - 30);
    cached.lastMessageAt = Date.now();
    liveChats.set(resolved.jid, cached);
    return {
      ok: true,
      sent: true,
      media: "image",
      recipient: resolved.isGroup ? String(resolved.group?.subject || "WhatsApp group") : maskJid(resolved.jid),
    };
  }

  if (action === "update_chat_photo") {
    const resolved = await resolveAccountPeer(sock, db, ownerId, message);
    if (!resolved.jid || !resolved.isGroup) {
      return { ok: false, code: "GROUP_REQUIRED", error: "WhatsApp group moja iliyo allowlisted inahitajika kubadilisha group photo." };
    }
    const group = await sock.groupMetadata(resolved.jid);
    if (!isOwnAdmin(group, sock.user?.id)) {
      return { ok: false, code: "GROUP_ADMIN_REQUIRED", error: "Akaunti iliyounganishwa lazima iwe group admin." };
    }
    const encoded = typeof message.imageData === "string" ? message.imageData : "";
    const mime = typeof message.imageMimeType === "string" ? message.imageMimeType.toLowerCase() : "";
    if (!["image/jpeg", "image/png", "image/webp"].includes(mime) ||
        !encoded || encoded.length > 2800000 ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
      return { ok: false, code: "INVALID_PROFILE_IMAGE", error: "Ambatisha JPG, PNG au WEBP isiyozidi 2 MB." };
    }
    const bytes = Buffer.from(encoded, "base64");
    if (!bytes.length || bytes.length > 2 * 1024 * 1024) {
      return { ok: false, code: "PROFILE_IMAGE_TOO_LARGE", error: "Picha imezidi 2 MB." };
    }
    const photo = await sharp(bytes, { limitInputPixels: 20_000_000 })
      .rotate()
      .resize(640, 640, { fit: "cover", position: "centre" })
      .webp({ quality: 88 })
      .toBuffer();
    await sock.updateProfilePicture(resolved.jid, { url: photo });
    await appendAudit(db, ownerId, resolved.jid, "set_group_photo", "success", "owner_approved_group_photo_update");
    return { ok: true, updated: "group_photo", group: String(group.subject || "WhatsApp group") };
  }

  if (action === "send_message") {
    const text = typeof message.message === "string" ? message.message.trim() : "";
    if (!text || text.length > 4096) return { ok: false, code: "INVALID_MESSAGE", error: "Ujumbe lazima uwe na herufi 1 hadi 4096." };
    const resolved = await resolveAccountPeer(sock, db, ownerId, message);
    if (!resolved.jid) return { ok: false, ...resolved };
    await sock.sendMessage(resolved.jid, { text });
    const cached = liveChats.get(resolved.jid) || {
      peer: resolved.jid,
      title: resolved.group ? String(resolved.group.subject || resolved.jid) : maskJid(resolved.jid),
      isGroup: resolved.isGroup,
      messages: [],
    };
    cached.messages.push({
      id: null,
      text: text.slice(0, 1800),
      sender: "you",
      fromMe: true,
      timestamp: Date.now(),
    });
    if (cached.messages.length > 30) cached.messages.splice(0, cached.messages.length - 30);
    cached.lastMessageAt = Date.now();
    liveChats.set(resolved.jid, cached);
    return {
      ok: true,
      sent: true,
      recipient: resolved.isGroup ? String(resolved.group?.subject || "WhatsApp group") : maskJid(resolved.jid),
    };
  }

  if (action === "block_user" || action === "unblock_user") {
    const resolved = await resolveAccountPeer(sock, db, ownerId, { peer: message.peer });
    if (!resolved.jid || resolved.isGroup) {
      return { ok: false, code: "INVALID_BLOCK_TARGET", error: "Block/unblock inahitaji namba moja ya mtu, si kundi." };
    }
    await sock.updateBlockStatus(resolved.jid, action === "block_user" ? "block" : "unblock");
    return { ok: true, blocked: action === "block_user", peer: maskJid(resolved.jid) };
  }

  return { ok: false, code: "UNSUPPORTED_ACCOUNT_ACTION", error: "Kitendo hiki hakijakamilishwa." };
}

export async function runWhatsAppLinkedDeviceSession(ws, user) {
  const ownerId = user.id;
  const leaseToken = randomBytes(16).toString("hex");
  let db;
  let sock;
  const liveChats = new Map();
  const liveContacts = new Map();
  let heartbeat;
  let closing = false;
  let deviceStatus = "pairing";
  let emergencyStop = false;
  let leaseClaimed = false;
  const current = { ws, sock: null };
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
    await claimLease(db, ownerId, leaseToken);
    leaseClaimed = true;
    const row = await ensureDeviceRow(db, ownerId);
    emergencyStop = row.emergency_stop === true;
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
      browser: Browsers.macOS("Desktop"),
      printQRInTerminal: false,
      syncFullHistory: true,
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
          await credentialSaveChain.catch(() => {});\n          await keys.clear().catch(() => {});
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

    sock.ev.on("messaging-history.set", (history) => {
      const chats = Array.isArray(history?.chats) ? history.chats : [];
      const contacts = Array.isArray(history?.contacts) ? history.contacts : [];
      const messages = Array.isArray(history?.messages) ? history.messages : [];
      for (const item of chats) {
        const peer = String(item?.id || "");
        if (!peer || peer === "status@broadcast") continue;
        const previous = liveChats.get(peer) || { peer, messages: [] };
        liveChats.set(peer, {
          ...previous,
          peer,
          title: String(item?.name || item?.subject || previous.title || peer).slice(0, 120),
          isGroup: peer.endsWith("@g.us"),
          unreadCount: Number(item?.unreadCount || previous.unreadCount || 0),
        });
      }
      for (const item of messages.slice(-5000)) {
        const peer = String(item?.key?.remoteJid || "");
        const text = messageText(item);
        if (!peer || peer === "status@broadcast" || !text) continue;
        const previous = liveChats.get(peer) || {
          peer,
          title: String(item?.pushName || peer).slice(0, 120),
          isGroup: peer.endsWith("@g.us"),
          messages: [],
        };
        const messageItem = {
          id: String(item?.key?.id || ""),
          text: text.slice(0, 1800),
          sender: item?.key?.fromMe === true
            ? "you"
            : maskJid(item?.key?.participant || peer),
          pushName: String(item?.pushName || "").slice(0, 80),
          fromMe: item?.key?.fromMe === true,
          timestamp: Number(item?.messageTimestamp || 0) * 1000 || Date.now(),
        };
        previous.messages = [...(previous.messages || []), messageItem].slice(-30);
        previous.lastMessageAt = messageItem.timestamp;
        liveChats.delete(peer);
        liveChats.set(peer, previous);
      }
      for (const item of contacts.slice(0, 200)) {
        const id = String(item?.id || "");
        if (!id) continue;
        liveContacts.set(id, {
          id,
          name: String(item?.name || item?.notify || "").slice(0, 80),
        });
      }
      while (liveChats.size > 100) liveChats.delete(liveChats.keys().next().value);
      while (liveContacts.size > 200) liveContacts.delete(liveContacts.keys().next().value);
      safeSend(ws, {
        type: "history.sync",
        platform: "whatsapp",
        chatCount: liveChats.size,
        contactCount: liveContacts.size,
        messageCount: messages.length,
        progress: Number.isFinite(Number(history?.progress)) ? Number(history.progress) : null,
        isLatest: history?.isLatest === true,
        syncType: String(history?.syncType || "unknown"),
      });
    });

    sock.ev.on("chats.upsert", (chats) => {
      for (const item of (chats || []).slice(0, 100)) {
        const peer = String(item?.id || "");
        if (!peer || peer === "status@broadcast") continue;
        const old = liveChats.get(peer) || { peer, messages: [] };
        liveChats.set(peer, {
          ...old,
          peer,
          title: String(item?.name || old.title || peer).slice(0, 120),
          isGroup: peer.endsWith("@g.us"),
          unreadCount: Number(item?.unreadCount || 0),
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
          title: String(item?.name || old.title || peer).slice(0, 120),
          isGroup: peer.endsWith("@g.us"),
        });
      }
    });

    sock.ev.on("messages.upsert", (payload) => {
      const records = (payload?.messages || []).slice(-3);
      for (const item of records) {
        const peer = String(item?.key?.remoteJid || "");
        const text = messageText(item);
        if (!peer || peer === "status@broadcast" || !text) continue;
        const fromMe = item?.key?.fromMe === true;
        const timestamp = Number(item?.messageTimestamp || 0) * 1000 || Date.now();
        const cached = liveChats.get(peer) || {
          peer,
          title: String(item?.pushName || peer).slice(0, 120),
          isGroup: peer.endsWith("@g.us"),
          messages: [],
        };
        const messageItem = {
          id: String(item?.key?.id || ""),
          text: text.slice(0, 1800),
          sender: fromMe ? "you" : maskJid(item?.key?.participant || peer),
          pushName: String(item?.pushName || "").slice(0, 80),
          fromMe,
          timestamp,
        };
        cached.messages = [...(cached.messages || []), messageItem].slice(-30);
        cached.lastMessageAt = timestamp;
        liveChats.delete(peer);
        liveChats.set(peer, cached);
        safeSend(ws, {
          type: "message.event",
          platform: "whatsapp",
          direction: fromMe ? "outgoing" : "incoming",
          peer,
          isGroup: peer.endsWith("@g.us"),
          messageId: messageItem.id,
          sender: messageItem.sender,
          pushName: messageItem.pushName,
          text: messageItem.text,
          timestamp,
        });
      }
      while (liveChats.size > 100) liveChats.delete(liveChats.keys().next().value);
    });

    sock.ev.on("contacts.upsert", (contacts) => {
      const safeContacts = (contacts || []).slice(0, 50).map((item) => ({
        id: String(item?.id || ""),
        name: String(item?.name || item?.notify || "").slice(0, 80),
      })).filter((item) => item.id);
      for (const item of safeContacts) liveContacts.set(item.id, item);
      while (liveContacts.size > 200) liveContacts.delete(liveContacts.keys().next().value);
      if (safeContacts.length) {
        safeSend(ws, { type: "contacts.event", platform: "whatsapp", contacts: safeContacts });
      }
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
        if (message.type === "account.action") {
          const result = await handleAccountAction(sock, db, ownerId, message, emergencyStop, liveChats, liveContacts);
          safeSend(ws, { type: "account.action.result", requestId, ...result });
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
