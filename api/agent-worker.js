import { createClient } from "@supabase/supabase-js";
import { buildMessagingActionPlan } from "../lib/messaging-agent.js";
import { runAgentOrchestration } from "../lib/agent-orchestrator.js";

const APPROVABLE_OPERATIONS = new Set([
  "send_message", "update_profile_name", "update_profile_status", "update_profile",
  "update_username", "rename_group", "update_group_description", "rename_chat",
  "update_chat_about", "mark_read", "chat_mute", "chat_unmute", "chat_pin",
  "chat_unpin", "mute_chat", "unmute_chat", "pin_message", "unpin_message",
]);

function reply(res, status, body) {
  res.setHeader("Cache-Control", "no-store, private");
  res.setHeader("X-Content-Type-Options", "nosniff");
  return res.status(status).json(body);
}

function serviceClient() {
  const url = process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("SUPABASE_WORKER_CONFIG_MISSING");
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } });
}

async function executeMessagingAction(ownerId, action, workerSecret) {
  const base = process.env.ETUZA_PUBLIC_APP_URL || "https://etuza-tunnel-plus-web.vercel.app";
  const response = await fetch(new URL("/api/telegram-auth", base), {
    method: "POST",
    headers: {
      "Authorization": "Bearer " + workerSecret,
      "X-Hub-Job-User-Id": ownerId,
      "Content-Type": "application/json",
      "Accept": "application/json",
    },
    body: JSON.stringify({
      action: action.platform === "whatsapp" ? "whatsappAccountAction" : "accountAction",
      operation: action.operation,
      arguments: action.arguments || {},
      confirmed: action.requiresConfirmation === true,
    }),
    signal: AbortSignal.timeout(85000),
  });
  const raw = await response.text();
  let data;
  try { data = JSON.parse(raw); } catch { throw new Error("MESSAGING_ENDPOINT_INVALID_RESPONSE"); }
  if (!response.ok || data?.ok !== true) {
    throw new Error(String(data?.error || "MESSAGING_ACTION_FAILED").slice(0, 300));
  }
  return data;
}

async function processTask(db, task, workerSecret) {
  const runId = task.run_id;
  const ownerResult = await db.auth.admin.getUserById(task.owner_id);
  const user = ownerResult.data?.user;
  if (ownerResult.error || !user || user.app_metadata?.role !== "admin") {
    throw new Error("SCHEDULE_OWNER_NOT_ADMIN");
  }

  const instruction = String(task.instruction || "").slice(0, 12000);
  const messagingIntent = /whatsapp|telegram|inbox|ujumbe|message|group|channel|profile|username|akaunti/i.test(instruction);
  if (!messagingIntent) {
    const result = await runAgentOrchestration(db, user, { prompt: instruction });
    if (result.status < 200 || result.status >= 300) throw new Error(result.body?.error || "AGENT_TASK_FAILED");
    const { error } = await db.from("ai_scheduled_task_runs").update({
      status: "succeeded",
      completed_at: new Date().toISOString(),
      result: { reply: result.body?.reply || "", mode: result.body?.mode || "langgraph_multi_agent", selected_agents: result.body?.selected_agents || [] },
    }).eq("id", runId);
    if (error) throw new Error("SCHEDULE_RUN_SAVE_FAILED");
    return { status: "succeeded", taskId: task.task_id, runId };
  }

  const plan = await buildMessagingActionPlan(db, user, {
    prompt: instruction,
    conversationContext: "",
  });
  if (plan.status < 200 || plan.status >= 300) throw new Error(plan.body?.error || "MESSAGING_PLAN_FAILED");
  const actions = Array.isArray(plan.body?.actions) ? plan.body.actions : [];
  const executed = [];
  const pending = [];
  const failures = [];

  for (const action of actions.slice(0, 4)) {
    const write = action.requiresConfirmation === true;
    const preapproved = task.action_policy === "approved_scope" &&
      APPROVABLE_OPERATIONS.has(action.operation) &&
      Array.isArray(task.approved_operations) &&
      task.approved_operations.includes(action.operation);
    if (write && !preapproved) {
      pending.push(action);
      continue;
    }
    try {
      const result = await executeMessagingAction(task.owner_id, action, workerSecret);
      executed.push({ platform: action.platform, operation: action.operation, summary: action.summary, result });
    } catch (error) {
      failures.push({ platform: action.platform, operation: action.operation, error: String(error?.message || "ACTION_FAILED").slice(0, 240) });
    }
  }

  const status = pending.length ? "awaiting_confirmation" : failures.length ? "failed" : "succeeded";
  const { error } = await db.from("ai_scheduled_task_runs").update({
    status,
    completed_at: new Date().toISOString(),
    action_plan: actions,
    result: { reply: String(plan.body?.reply || ""), executed, pending, failures },
    error: failures.length ? failures.map(x => x.error).join("; ").slice(0, 1000) : null,
  }).eq("id", runId);
  if (error) throw new Error("SCHEDULE_RUN_SAVE_FAILED");
  return { status, taskId: task.task_id, runId, executed: executed.length, pending: pending.length, failures: failures.length };
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return reply(res, 405, { error: "Method not allowed" });
  }
  const workerSecret = process.env.HUB_IMPORT_WORKER_SECRET || process.env.CRON_SECRET;
  const match = /^Bearer\\s+(.+)$/i.exec(req.headers.authorization || "");
  if (!workerSecret || !match || match[1] !== workerSecret) {
    return reply(res, 401, { error: "Worker authentication required" });
  }

  let db;
  try {
    db = serviceClient();
    const { data: tasks, error } = await db.rpc("claim_due_ai_scheduled_tasks", { p_limit: 10 });
    if (error) throw new Error("SCHEDULE_CLAIM_FAILED");
    const outcomes = [];
    for (const task of tasks || []) {
      try {
        outcomes.push(await processTask(db, task, workerSecret));
        await db.from("ai_scheduled_tasks").update({ last_error: null, updated_at: new Date().toISOString() }).eq("id", task.task_id);
      } catch (error) {
        const message = String(error?.message || "SCHEDULE_TASK_FAILED").slice(0, 1000);
        await db.from("ai_scheduled_task_runs").update({
          status: "failed", completed_at: new Date().toISOString(), error: message,
          result: { error: message },
        }).eq("id", task.run_id);
        await db.from("ai_scheduled_tasks").update({ last_error: message, updated_at: new Date().toISOString() }).eq("id", task.task_id);
        outcomes.push({ status: "failed", taskId: task.task_id, runId: task.run_id, error: message });
      }
    }
    return reply(res, 200, { ok: true, claimed: (tasks || []).length, outcomes });
  } catch (error) {
    console.error("[agent-worker] failed", { code: String(error?.message || "unknown").slice(0, 120) });
    return reply(res, 503, { error: "ETUZA AI background worker haijaweza kukamilisha kazi." });
  }
}
