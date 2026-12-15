import { createClient } from "@supabase/supabase-js";
import { searchCovers } from "../lib/cover-sources.js";

function fail(res, status, message) {
  res.setHeader("Cache-Control", "no-store");
  return res.status(status).json({ error: message });
}

export default async function handler(req, res) {
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return fail(res, 405, "Method not allowed");
  }

  const authorization = String(req.headers.authorization || "");
  const token = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  if (!token) return fail(res, 401, "Admin login required");

  const supabaseUrl = process.env.VITE_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceKey) return fail(res, 503, "Cover lookup authentication is not configured");

  const supabase = createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: userData, error: userError } = await supabase.auth.getUser(token);
  const user = userData?.user;
  if (userError || !user || user.app_metadata?.role !== "admin") {
    return fail(res, 403, "Admin access required");
  }

  const query = String(req.query?.title || "").trim();
  const category = String(req.query?.category || "movie").trim();
  if (query.length < 2 || query.length > 120) {
    return fail(res, 400, "Enter a title between 2 and 120 characters");
  }

  const results = [];
  const seen = new Set();
  const add = item => {
    if (!item || !item.posterUrl) return;
    const key = item.posterUrl.toLowerCase();
    if (!seen.has(key)) { seen.add(key); results.push(item); }
  };

  for (const item of await searchCovers(query, category)) add(item);

  res.setHeader("Cache-Control", "private, max-age=60");
  return res.status(200).json({ results, providers: ["Movies API", "iTunes", "Wikipedia", "Cinemeta", "TVmaze", "Jikan"] });
}
