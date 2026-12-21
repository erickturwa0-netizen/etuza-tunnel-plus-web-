import { createClient } from "@supabase/supabase-js";

const APPROVABLE_OPERATIONS = new Set([
  "send_message", "update_profile_name", "update_profile_status", "update_profile",
  "update_username", "rename_group", "update_group_description", "rename_chat",
  "update_chat_about", "mark_read", "chat_mute", "chat_unmute", "chat_pin",
  "chat_unpin", "mute_chat", "unmute_chat", "pin_message", "unpin_message",
]);

function reply(res, status, body) {
  res.setHeader("Cache-Control", "no-store, private");
  res.setHeader("Vary", "Authorization");
  return res.status(status).json(body);
}

async function authenticate(req) {
  const match = /^Bearer\\s+(.+)$/i.exec(req.headers.authorization || "");
  if (!match) return { error: "Sign in required", status: 401 };
  const url = process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL;
  const key = process.env.VITE_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY;
  if (!url || !key) return { error: "Supabase configuration is missing", status: 503 };
  const client = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { Authorization: "Bearer " + match[1] } },
  });
  const { data, error } = await client.auth.getUser(match[1]);
  if (error || !data.user) return { error: "Session is invalid or expired", status: 401 };
  if (data.user.app_metadata?.role !== "admin") return { error: "ETUZA AI Admin access inahitajika.", status: 403 };
  return { client, user: data.user, accessToken: match[1] };
}

function safeText(value, max) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function parseJson(value) {
  const raw = String(value || "").replace(/```(?:json)?/gi, "").trim();
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try { return JSON.parse(raw.slice(start, end + 1)); } catch { return null; }
}

async function planSchedule(client, prompt, now, timezone) {
  const { data: settings, error } = await client.from("ai_settings")
    .select("enabled,base_url,default_model,enabled_models").eq("id", 1).single();
  if (error || !settings?.enabled || !settings.base_url || !settings.default_model) {
    return { status: 503, body: { error: "AI settings hazijapatikana au AI imezimwa." } };
  }
  const model = settings.default_model;
  const fullPrompt = [
    "You are ETUZA AI's schedule parser. Convert the user's natural-language scheduling request into one JSON object only.",
    "Do not execute anything. Do not invent missing dates, targets, chat names, or account identifiers.",
    "Use the supplied current local time and timezone. Convert the first run to an ISO-8601 timestamp with offset or Z.",
    "scheduleType must be 'once' or 'interval'. For repeating schedules, use intervalSeconds between 60 and 31536000; use 86400 for daily and 604800 for weekly. For once, intervalSeconds must be null.",
    "If the instruction requests WhatsApp or Telegram operations, set platforms accordingly and list exact operation names in proposedOperations. Only use: send_message, update_profile_name, update_profile_status, update_profile, update_username, rename_group, update_group_description, rename_chat, update_chat_about, mark_read, chat_mute, chat_unmute, chat_pin, chat_unpin, mute_chat, unmute_chat, pin_message, unpin_message.",
    "For scheduled account changes or messages, set actionPolicy='approved_scope'. For read-only monitoring or reminders, set actionPolicy='read_only'. Never schedule destructive or privacy-bypassing operations.",
    "Return {title,instruction,scheduleType,runAt,intervalSeconds,timezone,actionPolicy,proposedOperations,summary}.",
    "Current local time: " + now,
    "Timezone: " + timezone,
    "User request: " + prompt,
  ].join("\\n\\n");
  const endpoint = new URL(settings.base_url);
  endpoint.searchParams.set("text", fullPrompt);
  endpoint.searchParams.set("model", model);
  try {
    const response = await fetch(endpoint.toString(), { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(55000) });
    const raw = await response.text();
    let payload;
    try { payload = JSON.parse(raw); } catch { throw new Error("AI_PROVIDER_INVALID_JSON"); }
    if (!response.ok || payload?.success === false) throw new Error("AI_PROVIDER_HTTP_" + response.status);
    const rawReply = typeof payload?.reply === "string" ? payload.reply
      : typeof payload?.response === "string" ? payload.response
        : typeof payload?.output === "string" ? payload.output : "";
    const parsed = parseJson(rawReply);
    if (!parsed) throw new Error("AI_SCHEDULE_PARSE_FAILED");
    const scheduleType = parsed.scheduleType === "interval" ? "interval" : "once";
    const runAt = new Date(parsed.runAt);
    if (!Number.isFinite(runAt.getTime()) || runAt.getTime() <= Date.now() - 30000) {
      return { status: 422, body: { error: "Muda wa kwanza wa ratiba hauko wazi au tayari umepita. Taja muda wa baadaye." } };
    }
    const proposedOperations = Array.isArray(parsed.proposedOperations)
      ? [...new Set(parsed.proposedOperations.filter(x => typeof x === "string" && APPROVABLE_OPERATIONS.has(x)))]
      : [];
    const actionPolicy = parsed.actionPolicy === "approved_scope" && proposedOperations.length
      ? "approved_scope" : "read_only";
    const intervalSeconds = scheduleType === "interval" ? Number(parsed.intervalSeconds) : null;
    if (scheduleType === "interval" && (!Number.isInteger(intervalSeconds) || intervalSeconds < 60 || intervalSeconds > 31536000)) {
      return { status: 422, body: { error: "Muda wa kurudia ratiba hauko ndani ya mipaka inayoruhusiwa." } };
    }
    return {
      status: 200,
      body: {
        ok: true,
        plan: {
          title: safeText(parsed.title, 240) || "ETUZA AI scheduled task",
          instruction: safeText(parsed.instruction, 12000) || prompt,
          scheduleType,
          runAt: runAt.toISOString(),
          intervalSeconds,
          timezone: safeText(parsed.timezone, 80) || timezone,
          actionPolicy,
          proposedOperations,
          summary: safeText(parsed.summary, 1000) || "Ratiba imeandaliwa; hakiki maelezo kabla ya kuhifadhi.",
        },
      },
    };
  } catch (error) {
    console.error("[agent-schedule] planning_failed", { code: String(error?.message || "unknown").slice(0, 100) });
    return { status: 502, body: { error: "ETUZA AI haikuweza kutafsiri muda wa ratiba. Eleza tarehe, muda na marudio kwa uwazi." } };
  }
}

export default async function handler(req, res) {
  if (req.method === "OPTIONS") {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
    return res.status(204).end();
  }
  if (!["GET", "POST"].includes(req.method || "")) {
    res.setHeader("Allow", "GET, POST, OPTIONS");
    return reply(res, 405, { error: "Method not allowed" });
  }
  const auth = await authenticate(req);
  if (auth.error) return reply(res, auth.status, { error: auth.error });
  const body = req.body && typeof req.body === "object" ? req.body : {};
  const action = String(req.method === "GET" ? req.query?.action || "list" : body.action || "list");

  if (action === "list") {
    const [tasks, runs] = await Promise.all([
      auth.client.from("ai_scheduled_tasks")
        .select("id,title,instruction,schedule_type,timezone,next_run_at,interval_seconds,status,action_policy,approved_operations,max_runs,run_count,last_run_at,last_error,created_at")
        .eq("owner_id", auth.user.id).order("next_run_at", { ascending: true }).limit(100),
      auth.client.from("ai_scheduled_task_runs")
        .select("id,task_id,status,scheduled_for,started_at,completed_at,result,action_plan,error,created_at")
        .eq("owner_id", auth.user.id).order("created_at", { ascending: false }).limit(30),
    ]);
    if (tasks.error || runs.error) return reply(res, 503, { error: "Ratiba au historia yake haipatikani." });
    return reply(res, 200, { ok: true, tasks: tasks.data || [], runs: runs.data || [] });
  }

  if (action === "plan") {
    const prompt = safeText(body.prompt, 8000);
    const now = safeText(body.currentLocalTime, 80);
    const timezone = safeText(body.timezone, 80) || "UTC";
    if (!prompt) return reply(res, 400, { error: "Andika agizo la ratiba." });
    const result = await planSchedule(auth.client, prompt, now || new Date().toISOString(), timezone);
    return reply(res, result.status, result.body);
  }

  if (action === "create") {
    if (body.confirmed !== true) return reply(res, 409, { error: "Thibitisha kuhifadhi ratiba kwanza.", code: "USER_CONFIRMATION_REQUIRED" });
    const title = safeText(body.title, 240);
    const instruction = safeText(body.instruction, 12000);
    const scheduleType = body.scheduleType === "interval" ? "interval" : "once";
    const nextRun = new Date(body.runAt);
    const intervalSeconds = scheduleType === "interval" ? Number(body.intervalSeconds) : null;
    const timezone = safeText(body.timezone, 80) || "UTC";
    if (!title || !instruction || !Number.isFinite(nextRun.getTime()) || nextRun.getTime() <= Date.now() - 30000) {
      return reply(res, 400, { error: "Ratiba inahitaji jina, agizo na muda wa baadaye." });
    }
    if (scheduleType === "interval" && (!Number.isInteger(intervalSeconds) || intervalSeconds < 60 || intervalSeconds > 31536000)) {
      return reply(res, 400, { error: "Interval lazima iwe kati ya dakika 1 na mwaka 1." });
    }
    const proposed = Array.isArray(body.approvedOperations)
      ? [...new Set(body.approvedOperations.filter(x => typeof x === "string" && APPROVABLE_OPERATIONS.has(x)))]
      : [];
    const actionPolicy = body.actionPolicy === "approved_scope" && proposed.length ? "approved_scope" : "read_only";
    if (actionPolicy === "approved_scope" && body.approvalConfirmed !== true) {
      return reply(res, 409, { error: "Thibitisha wazi ruhusa ya vitendo vinavyorudiwa kabla ya kuhifadhi ratiba.", code: "SCHEDULE_SCOPE_CONFIRMATION_REQUIRED" });
    }
    const maxRuns = body.maxRuns == null ? null : Math.max(1, Math.min(10000, Math.floor(Number(body.maxRuns) || 1)));
    const { data, error } = await auth.client.from("ai_scheduled_tasks").insert({
      owner_id: auth.user.id, title, instruction, schedule_type: scheduleType,
      timezone, next_run_at: nextRun.toISOString(), interval_seconds: intervalSeconds,
      status: "active", action_policy: actionPolicy,
      approved_operations: actionPolicy === "approved_scope" ? proposed : [],
      approval_confirmed_at: actionPolicy === "approved_scope" ? new Date().toISOString() : null,
      max_runs: maxRuns,
    }).select("id,title,instruction,schedule_type,timezone,next_run_at,interval_seconds,status,action_policy,approved_operations,max_runs,run_count").single();
    if (error) return reply(res, 503, { error: "Ratiba haijahifadhiwa." });
    return reply(res, 200, { ok: true, task: data });
  }

  if (["pause", "resume", "cancel"].includes(action)) {
    const id = safeText(body.id, 36);
    if (!/^[0-9a-f-]{36}$/i.test(id)) return reply(res, 400, { error: "Ratiba ID si sahihi." });
    const status = action === "pause" ? "paused" : action === "resume" ? "active" : "cancelled";
    const { data, error } = await auth.client.from("ai_scheduled_tasks")
      .update({ status, updated_at: new Date().toISOString() })
      .eq("id", id).eq("owner_id", auth.user.id)
      .select("id,status,title,next_run_at").maybeSingle();
    if (error || !data) return reply(res, 404, { error: "Ratiba haijapatikana au haijabadilishwa." });
    return reply(res, 200, { ok: true, task: data });
  }

  return reply(res, 400, { error: "Schedule action haijulikani." });
}
