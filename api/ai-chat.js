import handleAgent from "../lib/ai-agent-handler.js";
import { createClient } from "@supabase/supabase-js";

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
export default async function handler(req, res) {
  if (req.method === "OPTIONS") {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
    return res.status(204).end();
  }
  if (req.method === "POST" && req.body?.mode === "agent") return handleAgent(req, res);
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
