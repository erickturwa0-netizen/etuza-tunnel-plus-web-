import { executeTelegramAccountAction } from "./telegram-account-agent.js";
import { runWhatsAppAccountAction } from "../server/whatsapp-agent/src/account-actions.mjs";

function modelText(data) {
  for (const candidate of [data.reply, data.response, data.output, data.choices?.[0]?.message?.content]) {
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  }
  return "";
}

function parsePlan(raw) {
  const clean = String(raw || "").replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  const start = clean.indexOf("{");
  const end = clean.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("INVALID_PLAN");
  return JSON.parse(clean.slice(start, end + 1));
}

function clarify(reply) {
  return { status: 200, body: { success: true, executed: false, requiresClarification: true, reply } };
}

async function planWithModel(baseUrl, model, text) {
  const url = new URL(baseUrl);
  url.searchParams.set("text", text);
  url.searchParams.set("model", model);
  const response = await fetch(url.toString(), {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(45000),
  });
  const raw = await response.text();
  let data;
  try { data = JSON.parse(raw); } catch { throw new Error("PLANNER_INVALID_JSON"); }
  if (!response.ok || data.success === false) throw new Error("PLANNER_UNAVAILABLE");
  return parsePlan(modelText(data));
}

export async function runMessagingCommand(authClient, user, body = {}) {
  if (user.app_metadata?.role !== "admin") {
    return { status: 403, body: { success: false, error: "ETUZA AI Admin access inahitajika." } };
  }
  const prompt = typeof body.prompt === "string" ? body.prompt.trim().slice(0, 6000) : "";
  if (!prompt) return { status: 400, body: { success: false, error: "Andika amri kwanza." } };

  const [settingsResult, waResult, tgResult] = await Promise.all([
    authClient.from("ai_settings").select("enabled,default_model,enabled_models,base_url").eq("id", 1).single(),
    authClient.from("whatsapp_linked_devices").select("status,creds_ciphertext").eq("owner_id", user.id).maybeSingle(),
    authClient.from("hub_telegram_settings").select("status,session_enc").eq("id", 1).maybeSingle(),
  ]);
  const settings = settingsResult.data;
  if (settingsResult.error || !settings?.enabled || !settings.base_url) {
    return { status: 503, body: { success: false, error: "AI settings hazijapatikana." } };
  }

  const linked = {
    whatsapp: Boolean(waResult.data?.creds_ciphertext && ["connected", "disconnected"].includes(String(waResult.data?.status || ""))),
    telegram: Boolean(tgResult.data?.session_enc && tgResult.data?.status === "connected"),
  };
  const hasWhatsAppWord = /\bwhats\s?app\b/i.test(prompt);
  const hasTelegramWord = /\btelegram\b/i.test(prompt);
  if (hasWhatsAppWord && hasTelegramWord) {
    return clarify("Unataka kitendo hiki kifanyike kwenye WhatsApp au Telegram?");
  }
  let provider = hasWhatsAppWord ? "whatsapp" : hasTelegramWord ? "telegram" : "";
  if (!provider) {
    const active = Object.keys(linked).filter((key) => linked[key]);
    if (active.length === 1) provider = active[0];
    else if (active.length === 2) return clarify("Akaunti zote mbili zimeunganishwa. Chagua WhatsApp au Telegram kwenye amri yako.");
    else return clarify("Unganisha WhatsApp au Telegram kwenye Connectors kwanza, kisha andika amri tena.");
  }
  if (!linked[provider]) {
    return clarify(provider === "whatsapp"
      ? "WhatsApp haijaunganishwa. Fungua Connectors, link kwa QR, kisha rudia amri."
      : "Telegram haijaunganishwa. Unganisha personal account kwenye Connectors kisha rudia amri.");
  }

  const model = settings.enabled_models?.includes(body.model) ? body.model : settings.default_model;
  const context = typeof body.context === "string" ? body.context.trim().slice(-10000) : "";
  const attachmentList = Array.isArray(body.attachments) ? body.attachments.slice(0, 1) : [];
  const promptForPlanner = [
    "Return only JSON. You plan one explicit owner-requested action on the owner's own personal account.",
    "Use no assumptions. If target or exact message is missing, set needsClarification=true and ask.",
    "WhatsApp actions: get_profile, update_profile_name, update_profile_status, set_profile_photo, remove_profile_photo, list_groups, send_message, rename_group, update_group_description, add_participant, remove_participant.",
    "Telegram actions: get_profile, list_dialogs, list_contacts, get_messages, send_message, rename_chat, update_profile, update_username, upload_profile_photo, remove_profile_photo, set_chat_photo, mark_read, pin_message, edit_message.",
    "Never plan logout, account deletion, credential/session export, bulk unsolicited messages or bypasses of privacy settings.",
    "For profile picture actions an image attachment is required.",
    "For send_message include exact recipient in target and exact text in message.",
    "For rename_chat or rename_group include target and new name in value.",
    "For add_participant/remove_participant include target group and phoneNumber with country code.",
    "Output fields: provider, action, target, message, value, firstName, lastName, about, username, phoneNumber, messageId, confidence, needsClarification, clarification.",
    "Context: " + (context || "(none)"),
    "User request: " + prompt,
  ].join("\n");

  let plan;
  try {
    plan = await planWithModel(settings.base_url, model, promptForPlanner);
  } catch {
    return { status: 502, body: { success: false, error: "ETUZA AI haikuweza kutafsiri amri. Jaribu tena." } };
  }
  if (plan.needsClarification === true || Number(plan.confidence || 0) < 0.72) {
    return clarify(String(plan.clarification || "Tafadhali fafanua akaunti au chat unayotaka.").slice(0, 500));
  }
  if (String(plan.provider || "").toLowerCase() !== provider) {
    return clarify("Umeandika " + provider + " lakini AI imetambua " + String(plan.provider || "akaunti nyingine") + ". Thibitisha akaunti unayotaka.");
  }

  const action = String(plan.action || "").toLowerCase();
  const whatsappAllowed = new Set(["get_profile","update_profile_name","update_profile_status","set_profile_photo","remove_profile_photo","list_groups","send_message","rename_group","update_group_description","add_participant","remove_participant"]);
  const telegramAllowed = new Set(["get_profile","list_dialogs","list_contacts","get_messages","send_message","rename_chat","update_profile","update_username","upload_profile_photo","remove_profile_photo","set_chat_photo","mark_read","pin_message","edit_message"]);
  if (!(provider === "whatsapp" ? whatsappAllowed : telegramAllowed).has(action)) {
    return clarify("Kitendo hicho bado hakijaunganishwa kwenye agent. Jaribu amri ya profile, chat, ujumbe au group.");
  }

  const request = {
    ...plan,
    action,
    target: typeof plan.target === "string" ? plan.target.trim().slice(0, 180) : "",
    message: typeof plan.message === "string" ? plan.message.trim().slice(0, 4096) : "",
    value: typeof plan.value === "string" ? plan.value.trim().slice(0, 4096) : "",
    confirmed: true,
  };
  const usesTarget = ["send_message","get_messages","rename_chat","rename_group","update_group_description","add_participant","remove_participant","set_chat_photo","mark_read","pin_message","edit_message"].includes(action);
  if (usesTarget && !request.target) return clarify("Taja chat, group au channel unayotaka.");
  if (action === "send_message" && !request.message) return clarify("Ujumbe gani hasa nitume?");
  if (["rename_chat","rename_group"].includes(action) && !request.value) return clarify("Niandikie jina jipya unalotaka.");
  if (action === "update_profile_name" && !request.value) return clarify("Niandikie jina jipya la WhatsApp profile.");
  if (action === "update_username" && !request.username) return clarify("Niandikie Telegram username mpya bila @.");
  if (["add_participant","remove_participant"].includes(action) && !request.phoneNumber) return clarify("Weka namba yenye country code.");
  if (["set_profile_photo","upload_profile_photo","set_chat_photo"].includes(action)) {
    const photo = attachmentList.find((item) => String(item.mimeType || "").startsWith("image/"));
    if (!photo?.data) return clarify("Ambatisha picha ya logo/profile kwenye chat hii, kisha niambie niweke.");
    request.imageBase64 = photo.data;
    request.mimeType = photo.mimeType;
  }

  try {
    const result = provider === "telegram"
      ? await executeTelegramAccountAction(authClient, request)
      : await runWhatsAppAccountAction(user.id, request);
    let reply = "Kitendo cha " + provider + " kimekamilika.";
    if (action === "get_profile") {
      reply = provider === "whatsapp"
        ? "Nimepata WhatsApp profile yako. Jina: " + (result.profile?.name || "halijawekwa") + "."
        : "Nimepata Telegram profile yako. Jina: " + [result.profile?.firstName, result.profile?.lastName].filter(Boolean).join(" ") + (result.profile?.username ? " • @" + result.profile.username : "") + ".";
    } else if (action === "list_dialogs") {
      reply = "Nimepata chats " + (result.dialogs?.length || 0) + " kwenye Telegram account yako.";
    } else if (action === "get_messages") {
      reply = "Nimeleta ujumbe " + (result.messages?.length || 0) + " kutoka " + request.target + ".";
    } else if (action === "list_groups") {
      reply = "Nimepata WhatsApp groups " + (result.groups?.length || 0) + ".";
    } else if (action === "send_message") {
      reply = "Ujumbe umetumwa kupitia " + provider + " kwa " + request.target + ".";
    } else if (["rename_group","rename_chat"].includes(action)) {
      reply = "Jina limebadilishwa kuwa \"" + request.value + "\".";
    } else if (["set_profile_photo","upload_profile_photo","set_chat_photo"].includes(action)) {
      reply = "Picha imewekwa kwenye " + (action === "set_chat_photo" ? "chat/group" : "profile") + " yako.";
    } else if (action === "update_profile_name" || action === "update_profile" || action === "update_username" || action === "update_profile_status") {
      reply = "Taarifa za profile ya " + provider + " zimebadilishwa.";
    }
    return { status: 200, body: { success: true, executed: true, provider, action, result, reply } };
  } catch (error) {
    return { status: 502, body: { success: false, executed: false, error: String(error.message || "Account action failed").slice(0, 300) } };
  }
}
