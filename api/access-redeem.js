import { createClient } from "@supabase/supabase-js";

function reply(res, status, body) {
  res.setHeader("Cache-Control", "no-store, private");
  res.setHeader("Pragma", "no-cache");
  return res.status(status).json(body);
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return reply(res, 405, { ok: false, error: "Method not allowed" });
  }
  const code = typeof req.body?.code === "string" ? req.body.code.trim() : "";
  const deviceId = typeof req.body?.deviceId === "string" ? req.body.deviceId.trim() : "";
  const serverProfileId = typeof req.body?.serverProfileId === "string" ? req.body.serverProfileId.trim() : "";
  const sessionId = typeof req.body?.sessionId === "string" ? req.body.sessionId.trim() : "";
  const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (code.length < 10 || code.length > 40 ||
      deviceId.length < 8 || deviceId.length > 128 ||
      !uuidPattern.test(serverProfileId) || !uuidPattern.test(sessionId)) {
    return reply(res, 400, { ok: false, error: "Enter a valid code, device, server and VPN session identifier." });
  }
  const url = process.env.VITE_SUPABASE_URL;
  const key = process.env.VITE_SUPABASE_ANON_KEY;
  if (!url || !key) return reply(res, 503, { ok: false, error: "Access code service is not configured." });
  try {
    const client = createClient(url, key, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });
    const { data, error } = await client.rpc("redeem_vpn_access_code", {
      p_code: code,
      p_device_id: deviceId,
      p_server_profile_id: serverProfileId,
      p_access_session_id: sessionId,
    });
    if (error) return reply(res, 503, { ok: false, error: "Access code service could not verify this code." });
    if (!data || data.ok !== true) return reply(res, 400, data || { ok: false, error: "Code rejected." });
    return reply(res, 200, data);
  } catch {
    return reply(res, 503, { ok: false, error: "Access code service unavailable. Try again." });
  }
}
