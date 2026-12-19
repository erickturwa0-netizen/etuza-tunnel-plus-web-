import { createClient } from "@supabase/supabase-js";
import { findCover, searchCovers, isSearchableTitle } from "../lib/cover-sources.js";

export const config = { maxDuration: 60 };

const MAX_BACKFILL_IDS = 200;
const BACKFILL_CONCURRENCY = 32;

function reply(res, status, body, cache = "no-store, private") {
  res.setHeader("Cache-Control", cache);
  res.setHeader("Pragma", "no-cache");
  res.setHeader("X-Content-Type-Options", "nosniff");
  return res.status(status).json(body);
}

async function authorize(req) {
  const authorization = String(req.headers.authorization || "");
  const token = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  if (!token) return { error: [401, "Admin login required"] };

  const supabaseUrl = process.env.VITE_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceKey) return { error: [503, "Cover API authentication is not configured"] };

  const supabase = createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data, error } = await supabase.auth.getUser(token);
  const user = data?.user;
  if (error || !user || user.app_metadata?.role !== "admin") {
    return { error: [403, "Admin access required"] };
  }
  return { supabase };
}

async function searchHandler(req, res, supabase) {
  const query = String(req.query?.title || "").trim();
  const category = String(req.query?.category || "movie").trim();
  if (query.length < 2 || query.length > 120) {
    return reply(res, 400, { error: "Enter a title between 2 and 120 characters" });
  }

  const results = [];
  const seen = new Set();
  const add = item => {
    if (!item || !item.posterUrl) return;
    const key = item.posterUrl.toLowerCase();
    if (!seen.has(key)) { seen.add(key); results.push(item); }
  };
  for (const item of await searchCovers(query, category)) add(item);
  return reply(res, 200, {
    results,
    providers: ["Movies API", "iTunes", "Wikipedia", "Cinemeta", "TVmaze", "Jikan"],
  }, "private, max-age=60");
}

async function backfillHandler(req, res, db) {
  const rawIds = Array.isArray(req.body?.contentIds) ? req.body.contentIds : [];
  const contentIds = Array.from(new Set(rawIds.map(id => String(id || "").trim())
    .filter(id => /^[a-zA-Z0-9_-]{1,128}$/.test(id))))
    .slice(0, MAX_BACKFILL_IDS);
  if (!contentIds.length) {
    return reply(res, 400, { error: "Hakuna ID halali za movie zilizotumwa. Tuma hadi movie 200 kwa kila fungu." });
  }

  const { data: rows, error: queryError } = await db.from("hub_content")
    .select("id,title,content_type,content_category,cover_url,telegram_source_url")
    .in("id", contentIds);
  if (queryError) {
    console.error("[hub-cover-repair]", JSON.stringify({
      stage: "load_movies",
      code: String(queryError.code || "DB_ERROR").slice(0, 40),
      message: String(queryError.message || "Database query failed").slice(0, 180),
    }));
    return reply(res, 503, {
      error: "Imeshindikana kusoma movie zilizopo kwenye database.",
      details: String(queryError.message || "Database query failed").slice(0, 180),
    });
  }

  const movies = (rows || []).filter(row =>
    row.content_type === "movie" &&
    row.content_category === "movie" &&
    row.telegram_source_url &&
    !String(row.cover_url || "").trim()
  );

  let cursor = 0;
  let updated = 0;
  let noMatch = 0;
  let providerErrors = 0;
  let unsearchable = 0;
  let failed = 0;
  const providerErrorCounts = {};
  const providerErrorSamples = [];
  const results = [];
  const workers = Array.from({ length: Math.min(BACKFILL_CONCURRENCY, movies.length) }, async () => {
    while (cursor < movies.length) {
      const movie = movies[cursor++];
      try {
        if (!isSearchableTitle(movie.title)) {
          unsearchable++;
          results.push({ id: movie.id, title: movie.title, status: "unsearchable" });
          continue;
        }
        const diagnostics = [];
        const cover = await findCover(movie.title, "movie", "", diagnostics);
        if (!cover?.posterUrl) {
          if (diagnostics.length) {
            providerErrors++;
            for (const diagnostic of diagnostics) {
              providerErrorCounts[diagnostic.provider] = (providerErrorCounts[diagnostic.provider] || 0) + 1;
            }
            if (providerErrorSamples.length < 12) {
              providerErrorSamples.push({
                title: String(movie.title || "").slice(0, 100),
                providers: diagnostics.slice(0, 4),
              });
            }
            results.push({
              id: movie.id,
              title: movie.title,
              status: "provider_error",
              providers: diagnostics.slice(0, 4),
            });
          } else {
            noMatch++;
            results.push({ id: movie.id, title: movie.title, status: "no_match" });
          }
          continue;
        }
        const { data: saved, error: saveError } = await db.from("hub_content")
          .update({ cover_url: cover.posterUrl, updated_at: new Date().toISOString() })
          .eq("id", movie.id)
          .or("cover_url.is.null,cover_url.eq.")
          .select("id")
          .maybeSingle();
        if (saveError) throw saveError;
        if (saved?.id) {
          updated++;
          results.push({ id: movie.id, title: movie.title, status: "updated", source: cover.source });
        } else {
          results.push({ id: movie.id, title: movie.title, status: "skipped" });
        }
      } catch (error) {
        failed++;
        results.push({
          id: movie.id,
          title: movie.title,
          status: "failed",
          error: String(error?.message || "Cover lookup failed").slice(0, 180),
        });
      }
    }
  });
  await Promise.all(workers);
  return reply(res, 200, {
    ok: true,
    requested: contentIds.length,
    maxBatchSize: MAX_BACKFILL_IDS,
    processed: movies.length,
    updated,
    noMatch,
    providerErrors,
    unsearchable,
    providerErrorCounts,
    providerErrorSamples,
    failed,
    skipped: contentIds.length - movies.length,
    results,
  });
}

export default async function handler(req, res) {
  if (req.method !== "GET" && req.method !== "POST") {
    res.setHeader("Allow", "GET, POST");
    return reply(res, 405, { error: "Method not allowed" });
  }
  const auth = await authorize(req);
  if (auth.error) return reply(res, auth.error[0], { error: auth.error[1] });
  if (req.method === "GET") return searchHandler(req, res, auth.supabase);
  return backfillHandler(req, res, auth.supabase);
}
