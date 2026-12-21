

function resolveWhatsAppPeer(sock, rawTarget, groupsMap) {
  const target = String(rawTarget || "").trim();
  if (!target || target.length > 180) throw new Error("Taja mtu au group unayotaka.");
  if (/^[0-9]+-[0-9]+@g\.us$/.test(target)) {
    if (!groupsMap?.[target]) throw new Error("Akaunti hii si mwanachama wa group hilo.");
    return target;
  }
  if (/^[1-9]\d{7,14}$/.test(target.replace(/^\+/, ""))) {
    return target.replace(/^\+/, "") + "@s.whatsapp.net";
  }
  if (/^\d+@s\.whatsapp\.net$/.test(target)) return target;
  const matches = Object.values(groupsMap || {}).filter((group) =>
    String(group.subject || "").trim().toLowerCase() === target.toLowerCase()
  );
  if (matches.length === 1) return matches[0].id;
  if (matches.length > 1) throw new Error("Kuna makundi zaidi ya moja yenye jina hilo. Taja jina kamili zaidi.");
  throw new Error("Sijaweza kutambua chat hiyo. Tumia namba kamili ya mtu au jina halisi la group ulilopo.");
}

function parseWhatsAppImage(body) {
  const mimeType = String(body?.mimeType || "").toLowerCase();
  const encoded = typeof body?.imageBase64 === "string" ? body.imageBase64 : "";
  if (!["image/jpeg", "image/png", "image/webp"].includes(mimeType)) {
    throw new Error("Picha ya profile lazima iwe JPG, PNG au WEBP.");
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
  return bytes;
}

async function waitForWhatsAppOpen(sock, timeoutMs = 25000) {
  await new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.ev.off("connection.update", onUpdate);
      if (error) reject(error);
      else resolve();
    };
    const onUpdate = (update) => {
      if (update.connection === "open") finish();
      if (update.connection === "close") {
        const code = update.lastDisconnect?.error?.output?.statusCode;
        finish(new Error(code === DisconnectReason.loggedOut
          ? "WhatsApp Linked Device ime-logout. Scan QR tena."
          : "WhatsApp haikuweza kufungua session kwa sasa."));
      }
    };
    const timer = setTimeout(() => finish(new Error("WhatsApp session timeout. Jaribu tena.")), timeoutMs);
    sock.ev.on("connection.update", onUpdate);
  });
}

/**
 * Executes one owner-requested action using the saved linked-device credentials.
 * The WhatsApp session is opened only for this command and then closed.
 * It uses the same durable lease as the live QR/WebSocket connector to prevent
 * concurrent use of the same Signal session.
 */
export async function runWhatsAppAccountAction(ownerId, request = {}) {
  const action = String(request.action || "");
  const permitted = new Set([
    "get_profile",
    "update_profile_name",
    "update_profile_status",
    "set_profile_photo",
    "remove_profile_photo",
    "list_groups",
    "send_message",
    "rename_group",
    "update_group_description",
    "add_participant",
    "remove_participant",
  ]);
  if (!permitted.has(action)) {
    throw new Error("Kitendo hicho cha WhatsApp hakijaungwa mkono kwenye messaging agent.");
  }
  if (activeOwners.get(ownerId)?.ws?.readyState === 1) {
    throw new Error("WhatsApp connector ina session hai. Funga ukurasa wa QR/Groups kisha tuma amri tena.");
  }

  const db = serviceClient();
  const leaseToken = randomBytes(16).toString("hex");
  let leaseClaimed = false;
  let sock;
  let creds;
  let saveChain = Promise.resolve();
  let saveFailure = null;

  try {
    await claimLease(db, ownerId, leaseToken);
    leaseClaimed = true;
    const row = await ensureDeviceRow(db, ownerId);
    if (!row.creds_ciphertext) throw new Error("WhatsApp Linked Device haijaunganishwa. Unganisha QR kwanza.");
    if (row.emergency_stop === true && ["rename_group", "update_group_description", "add_participant", "remove_participant"].includes(action)) {
      throw new Error("Emergency Stop ya WhatsApp imewashwa; vitendo vya group vimezuiwa.");
    }

    creds = openJson(row, "creds_ciphertext", "creds_iv", "creds_tag");
    const keys = makeSignalKeyStore(db, ownerId);
    const auth = {
      creds,
      keys: makeCacheableSignalKeyStore(keys, logger),
    };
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

    sock.ev.on("creds.update", () => {
      saveChain = saveChain
        .catch(() => {})
        .then(() => saveCreds(db, ownerId, creds, row.status || "connected"))
        .catch(() => {
          saveFailure = new Error("Imeshindikana kuhifadhi WhatsApp session state.");
        });
    });

    await waitForWhatsAppOpen(sock);
    await updateDevice(db, ownerId, {
      status: "connected",
      user_jid: sock.user?.id || row.user_jid || null,
      phone_mask: maskJid(sock.user?.id || row.user_jid),
      last_seen_at: new Date().toISOString(),
      disconnect_reason: null,
    });

    let result;
    if (action === "get_profile") {
      let pictureUrl = null;
      try {
        pictureUrl = await sock.profilePictureUrl(sock.user?.id, "image");
      } catch { /* a private/missing profile photo is normal */ }
      result = {
        provider: "whatsapp",
        action,
        profile: {
          name: String(sock.user?.name || sock.user?.verifiedName || ""),
          phoneMask: maskJid(sock.user?.id),
          pictureAvailable: Boolean(pictureUrl),
          pictureUrl,
        },
      };
    } else if (action === "update_profile_name") {
      const name = String(request.value || "").trim();
      if (!name || name.length > 25) throw new Error("Jina la WhatsApp profile liwe herufi 1 hadi 25.");
      await sock.updateProfileName(name);
      result = { provider: "whatsapp", action, profileName: name };
    } else if (action === "update_profile_status") {
      const status = typeof request.value === "string" ? request.value.trim() : "";
      if (status.length > 139) throw new Error("WhatsApp About imezidi kikomo cha herufi 139.");
      await sock.updateProfileStatus(status);
      result = { provider: "whatsapp", action, updated: true, about: status };
    } else if (action === "set_profile_photo") {
      const sharp = (await import("sharp")).default;
      const image = parseWhatsAppImage(request);
      const resized = await sharp(image, { limitInputPixels: 20_000_000 })
        .rotate()
        .resize(640, 640, { fit: "cover", position: "centre" })
        .jpeg({ quality: 86, mozjpeg: true })
        .toBuffer();
      await sock.updateProfilePicture(sock.user?.id, resized);
      result = { provider: "whatsapp", action, updated: true };
    } else if (action === "remove_profile_photo") {
      await sock.removeProfilePicture(sock.user?.id);
      result = { provider: "whatsapp", action, removed: true };
    } else if (action === "list_groups") {
      const groupsMap = await sock.groupFetchAllParticipating();
      result = {
        provider: "whatsapp",
        action,
        groups: Object.values(groupsMap || {}).map((group) => ({
          jid: group.id,
          name: String(group.subject || "").slice(0, 180),
          participants: Array.isArray(group.participants) ? group.participants.length : 0,
        })).filter((group) => cleanGroupJid(group.jid)).slice(0, 100),
      };
    } else if (action === "send_message") {
      const message = typeof request.message === "string" ? request.message.trim() : "";
      if (!message || message.length > 4096) throw new Error("Ujumbe lazima uwe na herufi 1 hadi 4096.");
      const groupsMap = await sock.groupFetchAllParticipating();
      const jid = resolveWhatsAppPeer(sock, request.target, groupsMap);
      const sent = await sock.sendMessage(jid, { text: message });
      result = {
        provider: "whatsapp",
        action,
        sent: true,
        target: jid.endsWith("@g.us") ? "WhatsApp group" : maskJid(jid),
        messageId: sent?.key?.id || null,
      };
    } else {
      const groupsMap = await sock.groupFetchAllParticipating();
      const jid = resolveWhatsAppPeer(sock, request.target, groupsMap);
      const groupAction = {
        rename_group: "set_subject",
        update_group_description: "set_description",
        add_participant: "add_participant",
        remove_participant: "remove_participant",
      }[action];
      const resultAction = await handleGroupAction(sock, db, ownerId, {
        groupJid: jid,
        action: groupAction,
        value: request.value,
        phoneNumber: request.phoneNumber,
        confirmed: request.confirmed === true,
      }, row.emergency_stop === true);
      if (!resultAction.ok) {
        const error = new Error(resultAction.error || "WhatsApp group action imezuiwa.");
        error.code = resultAction.code;
        throw error;
      }
      result = { provider: "whatsapp", action, group: String(request.target || ""), result: resultAction.result };
    }

    await saveChain.catch(() => {});
    if (saveFailure) throw saveFailure;
    return result;
  } finally {
    if (sock) {
      try { await saveChain.catch(() => {}); } catch { /* state already being persisted */ }
      try { sock.end(new Error("ETUZA one-shot action complete")); } catch { /* socket already closing */ }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    if (leaseClaimed) {
      await updateDevice(db, ownerId, {
        status: "disconnected",
        disconnect_reason: "one_shot_action_complete",
      }).catch(() => {});
      await releaseLease(db, ownerId, leaseToken);
    }
  }
}
