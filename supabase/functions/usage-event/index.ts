import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const PROJECT_URL = Deno.env.get("SUPABASE_URL") ?? "";
const PUBLISHABLE_KEYS = (() => {
  try { return JSON.parse(Deno.env.get("SUPABASE_PUBLISHABLE_KEYS") ?? "{}"); } catch { return {}; }
})();
const PUBLIC_KEY = PUBLISHABLE_KEYS.default ?? Deno.env.get("SUPABASE_ANON_KEY") ?? "";
const SECRET_KEYS = (() => {
  try { return JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}"); } catch { return {}; }
})();
const SECRET_KEY = SECRET_KEYS.default ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const USING_LEGACY_SECRET = !SECRET_KEYS.default && Boolean(Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"));

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "apikey, authorization, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
function reply(status: number, body: Record<string, unknown>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return reply(405, { error: "Method not allowed" });
  if (!PROJECT_URL || !PUBLIC_KEY || !SECRET_KEY) return reply(503, { error: "Usage reporting service is not configured" });
  if ((req.headers.get("apikey") ?? "") !== PUBLIC_KEY) return reply(401, { error: "Invalid client key" });

  try {
    const body = await req.json();
    const sessionId = String(body?.sessionId ?? "").trim();
    const deviceId = String(body?.deviceId ?? "").trim();
    const serverProfileRaw = body?.serverProfileId;
    const serverProfileId = serverProfileRaw == null || serverProfileRaw === "" ? null : String(serverProfileRaw).trim();
    const event = String(body?.event ?? "").trim();
    const bytesUp = Number(body?.bytesUp ?? 0);
    const bytesDown = Number(body?.bytesDown ?? 0);
    const deviceLabel = String(body?.deviceLabel ?? "").slice(0, 160);
    const appVersion = String(body?.appVersion ?? "").slice(0, 60);

    if (!uuidPattern.test(sessionId) || deviceId.length < 8 || deviceId.length > 128 ||
        !["connected", "heartbeat", "disconnected"].includes(event) ||
        (serverProfileId !== null && !uuidPattern.test(serverProfileId)) ||
        !Number.isSafeInteger(bytesUp) || !Number.isSafeInteger(bytesDown) ||
        bytesUp < 0 || bytesDown < 0 || bytesUp > 1073741824 || bytesDown > 1073741824) {
      return reply(400, { error: "Invalid usage event payload" });
    }

    const rpcHeaders: Record<string, string> = {
      apikey: SECRET_KEY, "Content-Type": "application/json", Accept: "application/json",
    };
    if (USING_LEGACY_SECRET) rpcHeaders.Authorization = "Bearer " + SECRET_KEY;

    // Usage telemetry must not hold up the VPN client on slow mobile networks.
    // The Edge Function acknowledges the validated event immediately while the
    // database write continues in a managed background task.
    const persistUsageEvent = async () => {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 30_000);
      try {
        const rpcResponse = await fetch(
          (PROJECT_URL.endsWith("/") ? PROJECT_URL.slice(0, -1) : PROJECT_URL) + "/rest/v1/rpc/record_vpn_device_usage",
          {
            method: "POST",
            headers: rpcHeaders,
            signal: controller.signal,
            body: JSON.stringify({
              p_session_id: sessionId, p_device_id: deviceId, p_device_label: deviceLabel,
              p_server_profile_id: serverProfileId, p_app_version: appVersion, p_event: event,
              p_bytes_up: bytesUp, p_bytes_down: bytesDown,
            }),
          },
        );
        const result = await rpcResponse.json().catch(() => null);
        if (!rpcResponse.ok || !result || result.ok !== true) {
          console.error("record_vpn_device_usage failed", {
            status: rpcResponse.status,
            result,
            sessionId,
            event,
          });
          return;
        }
        console.info("Usage event persisted", { sessionId, event });
      } catch (error) {
        console.error("Usage event background persistence failed", { sessionId, event, error });
      } finally {
        clearTimeout(timeout);
      }
    };

    EdgeRuntime.waitUntil(persistUsageEvent());
    return reply(202, { ok: true, accepted: true, sessionId });
  } catch (error) {
    console.error("Usage event handler failed", error);
    return reply(400, { error: "Invalid usage event request" });
  }
});
