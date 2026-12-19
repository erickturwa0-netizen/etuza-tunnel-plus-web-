async function getJson(url, timeoutMs = 3000) {
  const response = await fetch(url, {
    headers: { Accept: "application/json", "User-Agent": "ETUZA-HUB/1.0 (cover lookup)" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error("Cover source returned " + response.status);
  return response.json();
}

function recordSourceError(diagnostics, provider, error) {
  if (!Array.isArray(diagnostics)) return;
  diagnostics.push({
    provider,
    message: String(error?.message || "Provider request failed").slice(0, 140),
  });
}

function cleanTitle(value) {
  return String(value || "")
    .normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .replace(/^\s*(?:cesser\d+\s+|telegram\s+movie\s+\d+\s*|movie\s+\d+\s*)/i, "")
    .replace(/\[[^\]]*\]|\([^)]*\)/g, " ")
    .replace(/\b(?:18|19|20|21)\d{2}\b/g, " ")
    .replace(/\b(?:dir|director|con)\s*:.*$/i, " ")
    .replace(/\b(?:latino?|lat|spanish|castellano|english|ingles|dual|vose|subesp|subtitles?|russian|ruso|web[ .-]?dl|webrip|bluray|brrip|hdrip|hdtv|h264|h265|x264|x265|2160p|1080p|720p|480p|4k)\b.*$/i, " ")
    .replace(/\b(?:audio|subs?)\s+dual\b.*$/i, " ")
    .toLowerCase().replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ")
    .trim().replace(/\s+/g, " ");
}

const GENERIC_TITLES = new Set([
  "telegram movie", "movie", "uptostream", "espanol latino", "espanol",
  "latino", "spanish", "english", "dual", "audio", "subtitles",
  "download", "stream", "film", "pelicula",
]);

export function buildTitleQueries(value) {
  const raw = String(value || "").trim();
  const year = extractYear(raw);
  const candidates = [];
  const seen = new Set();

  const add = part => {
    const cleaned = cleanTitle(part);
    if (!cleaned || cleaned.length < 2 || cleaned.length > 90) return;
    if (GENERIC_TITLES.has(cleaned)) return;
    if (/^(?:telegram movie|movie|uptostream|espanol latino)\s*\d*$/i.test(cleaned)) return;
    if (seen.has(cleaned)) return;
    seen.add(cleaned);
    candidates.push(year ? cleaned + " " + year : cleaned);
  };

  add(raw);
  add(raw.replace(/\[[^\]]*\]|\([^)]*\)/g, " "));

  for (const match of raw.matchAll(/\(([^()]*)\)|\[([^\[\]]*)\]/g)) {
    const inner = String(match[1] || match[2] || "")
      .replace(/\b(?:18|19|20|21)\d{2}\b/g, " ")
      .replace(/\b(?:usa|uk|españa|spain|mexico|latino|spanish|dual|vose|vose|subesp)\b/gi, " ");
    add(inner);
    for (const part of inner.split(/\s*(?:\/|\||;)\s*/)) add(part);
  }

  for (const part of raw.split(/\s+\/\s+/)) add(part);
  for (const part of raw.split(/\s*:\s*/)) add(part);

  // A Telegram caption may prepend a channel/uploader tag such as "cesser16".
  const withoutUploader = raw.replace(/^\s*[a-z]{3,}\d{1,5}\s+/i, "");
  if (withoutUploader !== raw) add(withoutUploader);

  const words = cleanTitle(raw).split(" ").filter(Boolean);
  if (words.length >= 5) {
    add(words.slice(0, 3).join(" "));
    add(words.slice(-3).join(" "));
  }

  return candidates.slice(0, 5);
}

export function isSearchableTitle(value) {
  return buildTitleQueries(value).length > 0;
}

function extractYear(value) {
  const match = String(value || "").match(/(?:\(|\b)((?:18|19|20|21)\d{2})(?:\)|\b)/);
  return match ? Number(match[1]) : null;
}

function titleScore(query, candidate) {
  const a = cleanTitle(query);
  const b = cleanTitle(candidate);
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.length > 5 && (b.startsWith(a) || a.startsWith(b))) return 0.88;
  const aw = new Set(a.split(" ").filter(w => w.length > 1));
  const bw = new Set(b.split(" ").filter(w => w.length > 1));
  if (!aw.size || !bw.size) return 0;
  let common = 0;
  for (const word of aw) if (bw.has(word)) common++;
  return common / Math.max(aw.size, bw.size);
}

function yearMatches(queryYear, candidateYear) {
  return !queryYear || !candidateYear || Number(queryYear) === Number(candidateYear);
}

function normalized(source, id, mediaType, title, posterUrl, releaseDate = "", overview = "", score = 0) {
  if (!posterUrl || !title || !/^https:\/\//i.test(posterUrl)) return null;
  return { id, mediaType, title, posterUrl, releaseDate, overview, source, score };
}

async function moviesApiCovers(query) {
  const url = new URL("https://movies-api.accel.li/api/v2/list_movies.json");
  url.searchParams.set("query_term", cleanTitle(query));
  url.searchParams.set("limit", "10");
  const data = await getJson(url);
  const queryYear = extractYear(query);
  return (data.data?.movies || []).map(movie => {
    const title = movie.title_long || movie.title || "";
    const year = Number(movie.year) || extractYear(title);
    const score = titleScore(query, title);
    if (score < 0.72 || !yearMatches(queryYear, year)) return null;
    const poster = movie.large_cover_image || movie.medium_cover_image || movie.small_cover_image || "";
    return normalized("Movies API", movie.id, "movie", title, poster, year ? String(year) : "",
      movie.summary || movie.description_full || "", score);
  }).filter(Boolean).sort((a, b) => {
    const aYear = queryYear && Number(a.releaseDate) === queryYear ? 1 : 0;
    const bYear = queryYear && Number(b.releaseDate) === queryYear ? 1 : 0;
    return bYear - aYear || b.score - a.score;
  });
}

async function wikipediaCovers(query, mediaType, diagnostics) {
  const search = new URL("https://en.wikipedia.org/w/api.php");
  search.searchParams.set("action", "query");
  search.searchParams.set("list", "search");
  search.searchParams.set("srsearch", query);
  search.searchParams.set("srlimit", "5");
  search.searchParams.set("format", "json");
  const data = await getJson(search);
  const candidates = (data.query?.search || [])
    .map(hit => ({ hit, score: titleScore(query, hit.title) }))
    .filter(item => item.score >= 0.72)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3);
  const items = await Promise.all(candidates.map(async ({ hit, score }) => {
    try {
      const summary = await getJson("https://en.wikipedia.org/api/rest_v1/page/summary/" + encodeURIComponent(hit.title.replace(/ /g, "_")));
      return normalized("Wikipedia", hit.pageid, mediaType, summary.title || hit.title,
        summary.originalimage?.source || summary.thumbnail?.source, "", summary.extract || "", score);
    } catch (error) {
      recordSourceError(diagnostics, "Wikipedia summary", error);
      return null;
    }
  }));
  return items.filter(Boolean).sort((a, b) => b.score - a.score);
}

async function imdbSuggestionCovers(query, diagnostics) {
  const url = "https://v3.sg.media-imdb.com/suggestion/titles/x/" +
    encodeURIComponent(String(query || "").toLowerCase()) + ".json";
  const data = await getJson(url, 2800);
  const queryYear = extractYear(query);
  const hits = Array.isArray(data.d) ? data.d : [];

  const matches = hits.map((hit, index) => {
    const qid = String(hit.qid || "").toLowerCase();
    const kind = String(hit.q || "").toLowerCase();
    if (qid && qid !== "movie") return null;
    if (!qid && kind && !["feature", "movie", "film"].includes(kind)) return null;

    const title = String(hit.l || "").trim();
    const year = Number(hit.y) || extractYear(title);
    if (!title || !yearMatches(queryYear, year)) return null;

    const image = hit.i;
    const poster = typeof image === "string" ? image
      : Array.isArray(image) ? image[0]
      : image?.imageUrl || image?.url || "";
    const textScore = titleScore(query, title);
    const exactYear = Boolean(queryYear && year && Number(queryYear) === Number(year));
    const rankScore = exactYear ? Math.max(0.78, 0.88 - index * 0.025) : 0;
    const score = Math.max(textScore, rankScore);
    if (score < 0.72) return null;
    return normalized("IMDb Suggestions", hit.id, "movie", title, poster,
      year ? String(year) : "", "", score);
  }).filter(Boolean).sort((a, b) => b.score - a.score);

  if (matches.length) return matches;

  // If IMDb returned a title ID but no artwork, Cinemeta can supply its poster.
  const firstTitle = hits.find(hit =>
    /^tt\d{7,9}$/i.test(String(hit.id || "")) &&
    (!hit.qid || String(hit.qid).toLowerCase() === "movie") &&
    (!queryYear || !hit.y || Number(hit.y) === Number(queryYear))
  );
  if (firstTitle) {
    try {
      const metaData = await getJson("https://v3-cinemeta.strem.io/meta/movie/" + firstTitle.id + ".json", 2800);
      const meta = metaData.meta || {};
      const title = meta.name || firstTitle.l || "";
      const poster = meta.poster || "";
      const score = Math.max(titleScore(query, title), queryYear && Number(meta.year) === Number(queryYear) ? 0.8 : 0);
      const item = normalized("Cinemeta via IMDb", firstTitle.id, "movie", title, poster,
        meta.year ? String(meta.year) : "", meta.description || "", score);
      if (item && score >= 0.72) return [item];
    } catch (error) {
      recordSourceError(diagnostics, "Cinemeta via IMDb", error);
    }
  }
  return [];
}

async function streamXCovers(query, diagnostics) {
  const bases = ["https://api.streamx.qzz.io", "https://streamx-api.pages.dev"];
  for (const base of bases) {
    try {
      const url = new URL("/search", base);
      url.searchParams.set("q", query);
      url.searchParams.set("type", "movie");
      const data = await getJson(url, 2800);
      const metas = Array.isArray(data.metas) ? data.metas
        : Array.isArray(data.results) ? data.results
        : [];
      const queryYear = extractYear(query);
      const matches = metas.map((meta, index) => {
        const title = meta.name || meta.title || "";
        const year = Number(meta.year) || extractYear(title);
        if (!title || !yearMatches(queryYear, year)) return null;
        const textScore = titleScore(query, title);
        const exactYear = Boolean(queryYear && year && Number(queryYear) === Number(year));
        const score = Math.max(textScore, exactYear ? Math.max(0.76, 0.84 - index * 0.025) : 0);
        if (score < 0.72) return null;
        return normalized("StreamX", meta.id, "movie", title, meta.poster || meta.posterUrl || "",
          year ? String(year) : "", meta.description || "", score);
      }).filter(Boolean).sort((a, b) => b.score - a.score);
      if (matches.length) return matches;
    } catch (error) {
      recordSourceError(diagnostics, base.includes("qzz.io") ? "StreamX" : "StreamX fallback", error);
    }
  }
  return [];
}

async function itunesCovers(query, diagnostics) {
  try {
    const url = new URL("https://itunes.apple.com/search");
    url.searchParams.set("term", cleanTitle(query));
    url.searchParams.set("media", "movie");
    url.searchParams.set("entity", "movie");
    url.searchParams.set("limit", "5");
    const data = await getJson(url);
    const queryYear = extractYear(query);
    const matches = (data.results || []).map(item => {
      const year = extractYear(item.releaseDate || "");
      return { item, year, score: titleScore(query, item.trackName) };
    }).filter(x => x.score >= 0.72 && yearMatches(queryYear, x.year))
      .sort((a, b) => {
        const aYear = queryYear && a.year === queryYear ? 1 : 0;
        const bYear = queryYear && b.year === queryYear ? 1 : 0;
        return bYear - aYear || b.score - a.score;
      });
    return matches.map(({ item, score }) => normalized("iTunes", item.trackId, "movie", item.trackName,
      (item.artworkUrl600 || item.artworkUrl100 || "").replace(/\d+x\d+bb/, "600x900bb"),
      item.releaseDate || "", item.longDescription || "", score)).filter(Boolean);
  } catch (error) {
    recordSourceError(diagnostics, "iTunes", error);
    return [];
  }
}

export async function searchCovers(query, category = "movie", imdbId = "", diagnostics = null) {
  const cleanQuery = cleanTitle(query) ? String(query).replace(/\s*\((?:18|19|20|21)\d{2}\)\s*$/i, "").replace(/\s+(?:18|19|20|21)\d{2}\s*$/i, "").trim().slice(0, 120) : "";
  if (cleanQuery.length < 2) return [];
  const results = [];
  const add = item => { if (item && !results.some(old => old.posterUrl === item.posterUrl)) results.push(item); };
  const validImdb = /^tt\d{7,9}$/i.test(String(imdbId || "")) ? String(imdbId) : "";

  if (category === "tv_series") {
    try {
      const url = new URL("https://api.tvmaze.com/search/shows");
      url.searchParams.set("q", cleanQuery);
      const data = await getJson(url);
      const matches = (data || []).map(entry => {
        const show = entry.show || {};
        return { show, score: titleScore(cleanQuery, show.name) };
      }).filter(x => x.score >= 0.72).sort((a, b) => b.score - a.score);
      for (const { show, score } of matches) add(normalized("TVmaze", show.id, "tv", show.name,
        show.image?.original || show.image?.medium, show.premiered || "",
        show.summary?.replace(/<[^>]*>/g, "") || "", score));
    } catch (error) { recordSourceError(diagnostics, "TVmaze", error); }
    if (!results.length) {
      try { for (const item of await wikipediaCovers(cleanQuery, "tv", diagnostics)) add(item); } catch (error) { recordSourceError(diagnostics, "Wikipedia", error); }
    }
    if (!results.length && validImdb) {
      try {
        const data = await getJson("https://v3-cinemeta.strem.io/meta/series/" + validImdb + ".json");
        const meta = data.meta || {};
        if (titleScore(cleanQuery, meta.name) >= 0.72) add(normalized("Cinemeta", validImdb, "tv", meta.name,
          meta.poster, meta.year ? String(meta.year) : "", meta.description || "", titleScore(cleanQuery, meta.name)));
      } catch (error) { recordSourceError(diagnostics, "Cinemeta series", error); }
    }
  } else if (category === "anime") {
    try {
      const url = new URL("https://api.jikan.moe/v4/anime");
      url.searchParams.set("q", cleanQuery);
      url.searchParams.set("limit", "5");
      const data = await getJson(url);
      const matches = (data.data || []).map(anime => ({ anime, score: Math.max(titleScore(cleanQuery, anime.title), titleScore(cleanQuery, anime.title_english)) }))
        .filter(x => x.score >= 0.72).sort((a, b) => b.score - a.score);
      for (const { anime, score } of matches) add(normalized("Jikan", anime.mal_id, "anime",
        anime.title_english || anime.title, anime.images?.jpg?.large_image_url || anime.images?.jpg?.image_url,
        anime.year ? String(anime.year) : "", anime.synopsis || "", score));
    } catch (error) { recordSourceError(diagnostics, "Jikan", error); }
    if (!results.length) {
      try { for (const item of await wikipediaCovers(cleanQuery, "anime", diagnostics)) add(item); } catch (error) { recordSourceError(diagnostics, "Wikipedia anime", error); }
    }
  } else {
    // Smart movie cover search: normalize the Telegram title, then query independent
    // IMDb, StreamX, YTS, iTunes, and Wikipedia sources in parallel.
    const queries = buildTitleQueries(query).slice(0, 3);
    for (let queryIndex = 0; queryIndex < queries.length && !results.length; queryIndex++) {
      const candidate = queries[queryIndex];
      const settled = await Promise.allSettled([
        imdbSuggestionCovers(candidate, diagnostics),
        streamXCovers(candidate, diagnostics),
        moviesApiCovers(candidate),
        itunesCovers(candidate, diagnostics),
        wikipediaCovers(candidate, "movie", diagnostics),
      ]);
      for (let i = 0; i < settled.length; i++) {
        const item = settled[i];
        if (item.status === "fulfilled") {
          for (const cover of (item.value || [])) add(cover);
        } else {
          const provider = ["IMDb Suggestions", "StreamX", "Movies API", "iTunes", "Wikipedia movie"][i];
          recordSourceError(diagnostics, provider, item.reason);
        }
      }
      results.sort((a, b) => b.score - a.score);
    }

    if (!results.length && validImdb) {
      try {
        const data = await getJson("https://v3-cinemeta.strem.io/meta/movie/" + validImdb + ".json");
        const meta = data.meta || {};
        if (titleScore(cleanQuery, meta.name) >= 0.72) add(normalized("Cinemeta", validImdb, "movie", meta.name,
          meta.poster, meta.year ? String(meta.year) : "", meta.description || "", titleScore(cleanQuery, meta.name)));
      } catch (error) { recordSourceError(diagnostics, "Cinemeta movie", error); }
    }
  }
  return results.slice(0, 15);
}

export async function findCover(query, category = "movie", imdbId = "", diagnostics = null) {
  const results = await searchCovers(query, category, imdbId, diagnostics);
  return results[0] || null;
}
