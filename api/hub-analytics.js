import { createClient } from "@supabase/supabase-js";

function reply(res, status, body) {
  res.setHeader("Cache-Control", "no-store, private");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("X-Content-Type-Options", "nosniff");
  return res.status(status).json(body);
}

async function getAdmin(req) {
  const match = /^Bearer\\s+(.+)$/i.exec(req.headers.authorization || "");
  if (!match) return { error: "Sign in required", status: 401 };
  const url = process.env.VITE_SUPABASE_URL;
  const anonKey = process.env.VITE_SUPABASE_ANON_KEY;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !anonKey || !serviceKey) return { error: "Supabase server configuration is missing", status: 503 };
  const accessToken = match[1];
  const authClient = createClient(url, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  const { data, error } = await authClient.auth.getUser(accessToken);
  if (error || !data.user) return { error: "Session is invalid or expired", status: 401 };
  if (data.user.app_metadata?.role !== "admin") return { error: "Admin access required", status: 403 };
  const db = createClient(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  return { db };
}

export default async function handler(req, res) {
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return reply(res, 405, { error: "Method not allowed" });
  }
  const auth = await getAdmin(req);
  if (auth.error) return reply(res, auth.status, { error: auth.error });
  try {
    const [eventsResult, streamsResult, downloadsResult] = await Promise.all([
      auth.db.from("hub_media_events")
        .select("id,content_id,content_title,device_id,device_label,action,occurred_at,last_seen_at")
        .order("occurred_at", { ascending: false }).limit(300),
      auth.db.from("hub_media_events").select("id", { count: "exact", head: true }).eq("action", "stream"),
      auth.db.from("hub_media_events").select("id", { count: "exact", head: true }).eq("action", "download"),
    ]);
    if (eventsResult.error || streamsResult.error || downloadsResult.error) {
      console.error("[hub-analytics] query_failed", eventsResult.error?.message, streamsResult.error?.message, downloadsResult.error?.message);
      return reply(res, 503, { error: "Imeshindikana kusoma takwimu za streaming na download." });
    }
    return reply(res, 200, {
      events: eventsResult.data || [],
      totals: { streams: streamsResult.count || 0, downloads: downloadsResult.count || 0 },
    });
  } catch (error) {
    console.error("[hub-analytics] request_failed", error?.message || error);
    return reply(res, 500, { error: "Analytics haipatikani kwa sasa." });
  }
}
