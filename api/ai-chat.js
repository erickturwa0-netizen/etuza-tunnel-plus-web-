import { createClient } from "@supabase/supabase-js";
import { Composio } from "@composio/core";

function send(res, status, body) {
  res.setHeader("Cache-Control", "no-store, private");
  res.setHeader("Vary", "Authorization");
  return res.status(status).json(body);
}
function getText(payload) {
  if (typeof payload?.reply === "string") return payload.reply;
  if (typeof payload?.response === "string") return payload.response;
  if (typeof payload?.output === "string") return payload.output;
  const content = payload?.choices?.[0]?.message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((part) => part?.text || "").join("");
  return "";
}

async function handleAgentToolsAction(action, req, res, authClient, user) {
  const apiKey = process.env.COMPOSIO_API_KEY;
  if (!apiKey) {
    return send(res, 503, {
      error: "COMPOSIO_API_KEY haijawekwa kwenye Vercel environment variables.",
      code: "COMPOSIO_NOT_CONFIGURED",
    });
  }

  const composio = new Composio({ apiKey, allowTracking: false });
  const ownerId = "etuza_" + user.id;
  const sessionId = typeof req.body?.sessionId === "string"
    ? req.body.sessionId.trim().slice(0, 200)
    : "";

  try {
    const session = action === "create_session"
      ? await composio.create(ownerId)
      : sessionId
        ? await composio.use(sessionId)
        : null;

    if (!session) {
      return send(res, 400, { error: "sessionId inahitajika. Anzisha session kwanza." });
    }

    // Sessions are bound to the authenticated Supabase user.
    if (session.config?.user_id !== ownerId) {
      return send(res, 403, { error: "Session hii si ya akaunti hii." });
    }

    if (action === "create_session") {
      return send(res, 200, { success: true, sessionId: session.sessionId });
    }

    if (action === "search") {
      const query = typeof req.body?.query === "string"
        ? req.body.query.trim().slice(0, 500)
        : "";
      if (query.length < 3) {
        return send(res, 400, { error: "Andika kazi unayotaka zana ifanye." });
      }
      const result = await session.executeMeta("COMPOSIO_SEARCH_TOOLS", {
        queries: [{ use_case: query }],
        session: { generate_id: true },
        search_strategy: "auto",
      });
      if (result.resultType !== "completed") {
        return send(res, 502, {
          error: result.error || "Composio haikuweza kutafuta tools.",
          resultType: result.resultType,
        });
      }
      return send(res, 200, {
        success: true,
        data: result.data,
        metaSessionId: result.data?.session?.id || null,
        logId: result.logId || null,
      });
    }

    if (action === "connect") {
      const toolkit = typeof req.body?.toolkit === "string"
        ? req.body.toolkit.trim().toLowerCase().slice(0, 80)
        : "";
      if (!/^[a-z0-9_]+$/.test(toolkit)) {
        return send(res, 400, { error: "Toolkit slug si sahihi." });
      }
      const connection = await session.authorize(toolkit);
      const redirectUrl = typeof connection?.redirectUrl === "string"
        ? connection.redirectUrl
        : "";
      if (!/^https:\/\//i.test(redirectUrl)) {
        return send(res, 502, { error: "Composio haikurudisha link salama ya kuunganisha." });
      }
      return send(res, 200, { success: true, toolkit, redirectUrl });
    }

    if (action === "schemas") {
      const toolSlug = typeof req.body?.toolSlug === "string"
        ? req.body.toolSlug.trim().toUpperCase().slice(0, 160)
        : "";
      if (!/^[A-Z0-9_]{3,160}$/.test(toolSlug)) {
        return send(res, 400, { error: "Tool slug si sahihi." });
      }
      const metaSessionId = typeof req.body?.metaSessionId === "string"
        ? req.body.metaSessionId.trim().slice(0, 200)
        : "";
      const result = await session.executeMeta("COMPOSIO_GET_TOOL_SCHEMAS", {
        tool_slugs: [toolSlug],
        include: ["input_schema"],
        ...(metaSessionId ? { session_id: metaSessionId } : {}),
      });
      if (result.resultType !== "completed") {
        return send(res, 502, {
          error: result.error || "Imeshindikana kupata input schema ya tool.",
          resultType: result.resultType,
        });
      }
      return send(res, 200, {
        success: true,
        data: result.data,
        logId: result.logId || null,
      });
    }

    if (action === "execute") {
      const toolSlug = typeof req.body?.toolSlug === "string"
        ? req.body.toolSlug.trim().toUpperCase().slice(0, 160)
        : "";
      if (!/^[A-Z0-9_]{3,160}$/.test(toolSlug)) {
        return send(res, 400, { error: "Tool slug si sahihi." });
      }
      if (req.body?.confirmed !== true) {
        return send(res, 409, {
          error: "Idhini ya mtumiaji inahitajika kabla ya tool call.",
          code: "USER_CONFIRMATION_REQUIRED",
        });
      }
      const args = req.body?.arguments &&
        typeof req.body.arguments === "object" &&
        !Array.isArray(req.body.arguments)
        ? req.body.arguments
        : null;
      if (!args) {
        return send(res, 400, { error: "arguments lazima iwe JSON object." });
      }
      const metaSessionId = typeof req.body?.metaSessionId === "string"
        ? req.body.metaSessionId.trim().slice(0, 200)
        : "";
      const result = await session.executeMeta("COMPOSIO_MULTI_EXECUTE_TOOL", {
        tools: [{ tool_slug: toolSlug, arguments: args }],
        sync_response_to_workbench: false,
        ...(metaSessionId ? { session_id: metaSessionId } : {}),
        thought: "Run the single tool action approved by the user.",
      });
      if (result.resultType !== "completed") {
        return send(res, 502, {
          success: false,
          resultType: result.resultType,
          error: result.error || "Tool haikukamilisha ombi.",
          logId: result.logId || null,
        });
      }
      const data = result.data;
      const errorCount = Number(data?.error_count || 0);
      const successCount = Number(data?.success_count || 0);
      if (errorCount > 0 || successCount < 1) {
        const firstError = Array.isArray(data?.results)
          ? data.results.find(item => item?.error)?.error
          : null;
        return send(res, 502, {
          success: false,
          resultType: result.resultType,
          error: firstError || "Composio haikukamilisha tool call.",
          data,
          logId: result.logId || null,
        });
      }
      return send(res, 200, {
        success: true,
        resultType: result.resultType,
        data,
        logId: result.logId || null,
      });
    }

    return send(res, 400, { error: "Agent tools action haijulikani." });
  } catch (error) {
    console.error("[agent-tools] request_failed", {
      action,
      message: String(error?.message || "unknown").slice(0, 180),
    });
    return send(res, 502, {
      error: "Composio tool service haikukamilisha ombi. Kagua connection na ujaribu tena.",
    });
  }
}

export default async function handler(req, res) {
  if (req.method === "OPTIONS") {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
    return res.status(204).end();
  }
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST, OPTIONS");
    return send(res, 405, { error: "Method not allowed" });
  }
  const match = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || "");
  if (!match) return send(res, 401, { error: "Sign in required" });
  const url = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
  const anonKey = process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY;
  if (!url || !anonKey) {
    return send(res, 503, { error: "Supabase configuration is missing in Vercel." });
  }
  const token = match[1];
  const authClient = createClient(url, anonKey, { auth: { persistSession: false, autoRefreshToken: false }, global: { headers: { Authorization: "Bearer " + token } } });
  const { data: auth, error: authError } = await authClient.auth.getUser(token);
  if (authError || !auth.user) return send(res, 401, { error: "Session is invalid or expired" });

  const agentAction = typeof req.body?.agentAction === "string"
    ? req.body.agentAction.trim()
    : "";
  if (agentAction) {
    return handleAgentToolsAction(agentAction, req, res, authClient, auth.user);
  }

  const text = typeof req.body?.text === "string" ? req.body.text.trim() : "";
  if (!text) return send(res, 400, { error: "Andika ujumbe kwanza." });
  if (text.length > 20000) return send(res, 413, { error: "Ujumbe ni mrefu sana. Kikomo ni herufi 20,000." });

  // This user-scoped client reads public AI settings and writes only this user's usage row through RLS.
  const { data: settings, error: settingsError } = await authClient.from("ai_settings").select("enabled,provider,base_url,default_model,enabled_models").eq("id", 1).single();
  if (settingsError || !settings) return send(res, 503, { error: "AI settings hazijapatikana." });
  if (!settings.enabled) return send(res, 503, { error: "ETUZA AI imezimwa kwa muda na admin." });
  const model = typeof req.body?.model === "string" && settings.enabled_models.includes(req.body.model) ? req.body.model : settings.default_model;
  if (!settings.enabled_models.includes(model)) return send(res, 503, { error: "Hakuna modeli ya AI iliyowashwa." });

  const started = Date.now();
  let status = "error";
  let reply = "";
  let errorCode = null;
  try {
    const endpoint = new URL(settings.base_url);
    endpoint.searchParams.set("text", text);
    endpoint.searchParams.set("model", model);
    const upstream = await fetch(endpoint.toString(), { method: "GET", headers: { Accept: "application/json" }, signal: AbortSignal.timeout(55000) });
    const raw = await upstream.text();
    let data;
    try { data = JSON.parse(raw); } catch { throw new Error("UPSTREAM_INVALID_JSON"); }
    if (!upstream.ok || data?.success === false) throw new Error("UPSTREAM_HTTP_" + upstream.status);
    reply = getText(data);
    if (!reply) throw new Error("UPSTREAM_EMPTY_REPLY");
    status = "success";
  } catch (error) {
    errorCode = error instanceof Error ? error.message.slice(0, 120) : "UPSTREAM_ERROR";
  }
  const latency = Date.now() - started;
  await authClient.from("ai_usage_logs").insert({
    user_id: auth.user.id,
    model,
    provider: settings.provider || "viscodev",
    status,
    latency_ms: latency,
    prompt_chars: text.length,
    response_chars: reply.length,
    error_code: errorCode,
  });
  if (status !== "success") return send(res, 502, { error: "AI provider haikujibu vizuri. Jaribu tena baadaye.", code: errorCode });
  res.setHeader("Access-Control-Allow-Origin", "*");
  return send(res, 200, { success: true, model, reply, latency_ms: latency });
}
