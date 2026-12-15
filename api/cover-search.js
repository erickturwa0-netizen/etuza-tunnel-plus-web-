import { createClient } from "@supabase/supabase-js";
import { findCover, searchCovers } from "../lib/cover-sources.js";

function fail(res, status, message) {
  res.setHeader("Cache-Control", "no-store");
  return res.status(status).json({ error: message });
}

export const config = { maxDuration: 60 };

export default async function handler(req, res) {
  // POST /api/cover-backfill is rewritten here to keep the Hobby deployment under its function limit.
  if (req.method === "POST" && req.query?.__action === "backfill") {
    const reply = (status, body) => {
      res.setHeader("Cache-Control", "no-store, private");
      res.setHeader("Pragma", "no-cache");
      res.setHeader("X-Content-Type-Options", "nosniff");
      return res.status(status).json(body);
    };

    const authorization = String(req.headers.authorization || "");
    const token = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
    if (!token) return reply(401, { error: "Admin login required" });

    const supabaseUrl = process.env.VITE_SUPABASE_URL;
    const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!supabaseUrl || !serviceKey) {
      return reply(503, { error: "Cover repair database access is not configured" });
    }

    const db = createClient(supabaseUrl, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: userData, error: userError } = await db.auth.getUser(token);
    const user = userData?.user;
    if (userError || !user || user.app_metadata?.role !== "admin") {
      return reply(403, { error: "Admin access required" });
    }

    const rawIds = Array.isArray(req.body?.contentIds) ? req.body.contentIds : [];
    const contentIds = Array.from(new Set(
      rawIds.map(id => String(id || "").trim()).filter(id =>
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)
      )
    )).slice(0, 6);
    if (!contentIds.length) return reply(400, { error: "No valid movie IDs were supplied" });

    const { data: rows, error: queryError } = await db.from("hub_content")
      .select("id,title,description,content_type,content_category,cover_url,telegram_source_url")
      .in("id", contentIds);
    if (queryError) return reply(503, { error: "Imeshindikana kusoma movie zilizopo." });

    // Repair all imported movies, including records that already have a poster.
    const movies = (rows || []).filter(row =>
      row.content_type === "movie" &&
      row.content_category === "movie" &&
      row.telegram_source_url
    );

    function cleanMovieTitle(value) {
      const firstLine = String(value || "").split(/\r?\n/).map(line => line.trim()).find(Boolean) || "";
      return firstLine
        .replace(/https?:\/\/\S+/gi, " ")
        .replace(/@[a-z0-9_]{3,}/gi, " ")
        .replace(/#[a-z0-9_]+/gi, " ")
        .replace(/\b(?:480p|720p|1080p|2160p|4k|hdrip|brrip|bluray|blu-ray|web[- ]?dl|webrip|x264|x265|hevc|hdtv|full\s*hd|download|watch\s*online|free\s*download)\b/gi, " ")
        .replace(/[🎬🍿📽️🔥⭐️💯]/gu, " ")
        .replace(/[|•]+/g, " ")
        .replace(/\s+/g, " ")
        .replace(/^[\s:;,.!_-]+|[\s:;,.!_-]+$/g, "")
        .slice(0, 150);
    }

    function displayMovieTitle(cover, query) {
      if (!cover?.title || Number(cover.score || 0) < 0.82) return "";
      const yearMatch = String(cover.releaseDate || query || "").match(/(?:18|19|20|21)\d{2}/);
      const year = yearMatch?.[0] || "";
      const name = String(cover.title).replace(/\s*\((?:18|19|20|21)\d{2}\)\s*$/, "").trim();
      const partMatch = String(query || "").match(/\b(?:part|pt\.?|disc|disk|cd|volume|vol\.?)\s*[-_. ]*([1-9]\d?|i{1,3}|iv)\b/i);
      const rawPart = String(partMatch?.[1] || "");
      const part = ({ i: 1, ii: 2, iii: 3, iv: 4 })[rawPart.toLowerCase()] || Number(rawPart) || 0;
      const base = name ? (year ? name + " (" + year + ")" : name) : "";
      return base ? base + (part ? " - Part " + part : "") : "";
    }

    let cursor = 0;
    let updated = 0;
    let coverUpdated = 0;
    let titleUpdated = 0;
    let noMatch = 0;
    let failed = 0;
    const results = [];
    const workers = Array.from({ length: Math.min(3, movies.length) }, async () => {
      while (cursor < movies.length) {
        const movie = movies[cursor++];
        try {
          const originalTitle = String(movie.title || "").trim();
          const cleanedTitle = cleanMovieTitle(originalTitle) || originalTitle;
          const cover = await findCover(cleanedTitle, "movie");
          const updates = {};
          const officialTitle = displayMovieTitle(cover, cleanedTitle);
          const nextTitle = officialTitle || cleanedTitle;
          const didUpdateTitle = Boolean(nextTitle && nextTitle !== originalTitle);
          const didUpdateCover = Boolean(!String(movie.cover_url || "").trim() && cover?.posterUrl);
          const didUpdateDescription = !String(movie.description || "").trim() && Boolean(cover?.overview);
          if (didUpdateTitle) updates.title = nextTitle;
          if (didUpdateCover) updates.cover_url = cover.posterUrl;
          if (didUpdateDescription) updates.description = String(cover.overview).trim().slice(0, 1200);
          if (!cover?.posterUrl) noMatch++;
          if (Object.keys(updates).length) {
            updates.updated_at = new Date().toISOString();
            const { error: saveError } = await db.from("hub_content").update(updates).eq("id", movie.id);
            if (saveError) throw saveError;
            updated++;
            if (didUpdateTitle) titleUpdated++;
            if (didUpdateCover) coverUpdated++;
            results.push({
              id: movie.id,
              originalTitle,
              title: updates.title || originalTitle,
              status: "updated",
              coverSource: updates.cover_url ? cover.source : null,
              titleUpdated: Boolean(updates.title),
              coverUpdated: Boolean(updates.cover_url),
            });
          } else {
            results.push({ id: movie.id, originalTitle, title: originalTitle, status: cover?.posterUrl ? "already_ok" : "no_match" });
          }
        } catch (error) {
          failed++;
          results.push({
            id: movie.id,
            title: movie.title,
            status: "failed",
            error: String(error?.message || "Movie repair failed").slice(0, 180),
          });
        }
      }
    });
    await Promise.all(workers);

    return reply(200, {
      ok: true,
      requested: contentIds.length,
      processed: movies.length,
      updated,
      coverUpdated,
      titleUpdated,
      noMatch,
      failed,
      skipped: contentIds.length - movies.length,
      results,
    });
  }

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
