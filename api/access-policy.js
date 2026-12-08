import { createClient } from "@supabase/supabase-js";

function reply(res, status, body) {
  res.setHeader("Cache-Control", "no-store, private");
  res.setHeader("Pragma", "no-cache");
  return res.status(status).json(body);
}

export default async function handler(req, res) {
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return reply(res, 405, { error: "Method not allowed" });
  }
  const deviceId = String(req.query?.deviceId || "").trim();
  const serverProfileId = String(req.query?.serverProfileId || "").trim();
  const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (deviceId.length < 8 || deviceId.length > 128 || !uuidPattern.test(serverProfileId)) {
    return reply(res, 200, { enabled: true, allowed: false, blocked: true, graceSeconds: 0, error: "Invalid device or server identifier" });
  }
  const url = process.env.VITE_SUPABASE_URL;
  const key = process.env.VITE_SUPABASE_ANON_KEY;
  if (!url || !key) {
    return reply(res, 200, { enabled: true, allowed: false, blocked: true, graceSeconds: 0, error: "Access policy backend is not configured" });
  }
  try {
    const client = createClient(url, key, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });
    const { data, error } = await client.rpc("get_vpn_access_policy", { p_device_id: deviceId, p_server_profile_id: serverProfileId });
    if (error || !data || typeof data !== "object") {
      return reply(res, 200, { enabled: true, allowed: false, blocked: true, graceSeconds: 0, error: "Access policy could not be verified" });
    }
    return reply(res, 200, data);
  } catch {
    return reply(res, 200, { enabled: true, allowed: false, blocked: true, graceSeconds: 0, error: "Access policy service unavailable" });
  }
}
