import { createClient } from "@supabase/supabase-js";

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
  const tmdbKey = process.env.TMDB_API_KEY;
  if (!supabaseUrl || !serviceKey || !tmdbKey) {
    return fail(res, 503, "TMDB cover lookup is not configured on the server");
  }

  const supabase = createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: userData, error: userError } = await supabase.auth.getUser(token);
  const user = userData?.user;
  if (userError || !user || user.app_metadata?.role !== "admin") {
    return fail(res, 403, "Admin access required");
  }

  const query = String(req.query?.title || "").trim();
  if (query.length < 2 || query.length > 120) {
    return fail(res, 400, "Enter a title between 2 and 120 characters");
  }

  try {
    const url = new URL("https://api.themoviedb.org/3/search/multi");
    url.searchParams.set("api_key", tmdbKey);
    url.searchParams.set("query", query);
    url.searchParams.set("include_adult", "false");
    url.searchParams.set("language", "en-US");
    url.searchParams.set("page", "1");

    const response = await fetch(url, { headers: { Accept: "application/json" } });
    if (!response.ok) return fail(res, 502, "TMDB search is temporarily unavailable");
    const payload = await response.json();
    const results = (payload.results || [])
      .filter(item => (item.media_type === "movie" || item.media_type === "tv") && item.poster_path)
      .slice(0, 8)
      .map(item => ({
        id: item.id,
        mediaType: item.media_type,
        title: item.title || item.name || query,
        overview: item.overview || "",
        releaseDate: item.release_date || item.first_air_date || "",
        posterUrl: "https://image.tmdb.org/t/p/w500" + item.poster_path,
      }));
    res.setHeader("Cache-Control", "private, max-age=60");
    return res.status(200).json({ results });
  } catch {
    return fail(res, 502, "TMDB search failed");
  }
}
