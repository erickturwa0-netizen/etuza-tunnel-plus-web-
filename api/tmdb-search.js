import { createClient } from "@supabase/supabase-js";

function fail(res, status, message) {
  res.setHeader("Cache-Control", "no-store");
  return res.status(status).json({ error: message });
}

async function getJson(url) {
  const response = await fetch(url, {
    headers: { Accept: "application/json", "User-Agent": "ETUZA-HUB/1.0 (cover lookup)" },
    signal: AbortSignal.timeout(7000),
  });
  if (!response.ok) throw new Error("Cover source returned " + response.status);
  return response.json();
}

function normalized(source, id, mediaType, title, posterUrl, releaseDate = "", overview = "") {
  if (!posterUrl || !title) return null;
  return { id, mediaType, title, posterUrl, releaseDate, overview, source };
}

async function fallbackCovers(query, category) {
  const results = [];
  const seen = new Set();
  const add = item => {
    if (!item) return;
    const key = item.posterUrl.toLowerCase();
    if (!seen.has(key)) { seen.add(key); results.push(item); }
  };

  // 1) iTunes Movie Search — no API key required.
  try {
    const url = new URL("https://itunes.apple.com/search");
    url.searchParams.set("term", query);
    url.searchParams.set("entity", "movie");
    url.searchParams.set("limit", "5");
    const data = await getJson(url);
    for (const item of data.results || []) {
      add(normalized("iTunes", item.trackId, "movie", item.trackName,
        (item.artworkUrl600 || item.artworkUrl100 || "").replace("100x100", "600x600"),
        item.releaseDate || "", item.longDescription || ""));
    }
  } catch { /* Continue to the next public source. */ }

  // 2) Wikipedia REST summary — useful for a movie/show page image.
  try {
    const page = encodeURIComponent(query.replace(/\s+/g, "_"));
    const data = await getJson("https://en.wikipedia.org/api/rest_v1/page/summary/" + page);
    const image = data.originalimage?.source || data.thumbnail?.source;
    add(normalized("Wikipedia", data.title || query, "movie", data.title || query,
      image, "", data.extract || ""));
  } catch { /* Continue to the next public source. */ }

  // 3) TVmaze — show poster and, when available, its IMDb ID.
  let tvmazeImdb = "";
  try {
    const url = new URL("https://api.tvmaze.com/search/shows");
    url.searchParams.set("q", query);
    const data = await getJson(url);
    for (const entry of data || []) {
      const show = entry.show || {};
      if (!tvmazeImdb && show.externals?.imdb) tvmazeImdb = show.externals.imdb;
      add(normalized("TVmaze", show.id, "tv", show.name,
        show.image?.original || show.image?.medium,
        show.premiered || "", show.summary?.replace(/<[^>]*>/g, "") || ""));
    }
  } catch { /* Continue to the next public source. */ }

  // 4) Cinemeta needs an IMDb ID (tt...). Use a supplied ID or one returned by TVmaze.
  try {
    const imdbId = /^tt\d+$/i.test(query) ? query : tvmazeImdb;
    if (imdbId) {
      const data = await getJson("https://v3-cinemeta.strem.io/meta/movie/" + encodeURIComponent(imdbId) + ".json");
      const meta = data.meta || {};
      add(normalized("Cinemeta", imdbId, "movie", meta.name || query,
        meta.poster || meta.background, meta.year ? String(meta.year) : "", meta.description || ""));
    }
  } catch { /* Continue to the next public source. */ }

  // 5) Jikan — anime artwork; kept as a labelled fallback result.
  try {
    const url = new URL("https://api.jikan.moe/v4/anime");
    url.searchParams.set("q", query);
    url.searchParams.set("limit", "5");
    const data = await getJson(url);
    for (const anime of data.data || []) {
      add(normalized("Jikan", anime.mal_id, "anime", anime.title,
        anime.images?.jpg?.large_image_url || anime.images?.jpg?.image_url,
        anime.year ? String(anime.year) : "", anime.synopsis || ""));
    }
  } catch { /* Public API rate limits should not block other cover sources. */ }

  // Prefer results matching the requested content category without discarding other sources.
  const preferred = category === "tv_series"
    ? ["tv", "movie", "anime"]
    : category === "anime"
      ? ["anime", "movie", "tv"]
      : ["movie", "tv", "anime"];
  results.sort((a, b) => preferred.indexOf(a.mediaType) - preferred.indexOf(b.mediaType));
  return results.slice(0, 15);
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

  // TMDB remains the first-choice provider when its server key is configured.
  const tmdbKey = process.env.TMDB_API_KEY;
  if (tmdbKey) {
    try {
      const url = new URL("https://api.themoviedb.org/3/search/multi");
      url.searchParams.set("api_key", tmdbKey);
      url.searchParams.set("query", query);
      url.searchParams.set("include_adult", "false");
      url.searchParams.set("language", "en-US");
      url.searchParams.set("page", "1");
      const payload = await getJson(url);
      for (const item of (payload.results || [])
        .filter(item => (item.media_type === "movie" || item.media_type === "tv") && item.poster_path)
        .slice(0, 8)) {
        add(normalized("TMDB", item.id, item.media_type, item.title || item.name || query,
          "https://image.tmdb.org/t/p/w500" + item.poster_path,
          item.release_date || item.first_air_date || "", item.overview || ""));
      }
    } catch { /* Public no-key sources below are the fallback. */ }
  }

  if (!results.length) {
    for (const item of await fallbackCovers(query, category)) add(item);
  }

  res.setHeader("Cache-Control", "private, max-age=60");
  return res.status(200).json({ results, providers: ["TMDB", "iTunes", "Wikipedia", "Cinemeta", "TVmaze", "Jikan"] });
}
