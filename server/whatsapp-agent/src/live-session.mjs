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
