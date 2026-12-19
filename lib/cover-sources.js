async function getJson(url) {
  const response = await fetch(url, {
    headers: { Accept: "application/json", "User-Agent": "ETUZA-HUB/1.0 (cover lookup)" },
    signal: AbortSignal.timeout(3000),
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
    .replace(/\s*\((?:18|19|20|21)\d{2}\)\s*$/i, "")
    .replace(/\s+(?:18|19|20|21)\d{2}\s*$/i, "")
    .normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ")
    .trim().replace(/\s+/g, " ");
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
    // Movie provider order: Movies API -> iTunes -> Wikipedia -> Cinemeta (IMDb ID required).
    try {
      for (const item of await moviesApiCovers(query)) add(item);
    } catch (error) { recordSourceError(diagnostics, "Movies API", error); }

    if (!results.length) {
      try {
        const url = new URL("https://itunes.apple.com/search");
        url.searchParams.set("term", cleanQuery);
        url.searchParams.set("media", "movie");
        url.searchParams.set("entity", "movie");
        url.searchParams.set("limit", "5");
        const data = await getJson(url);
        const queryYear = extractYear(query);
        const matches = (data.results || []).map(item => {
          const year = extractYear(item.releaseDate || "");
          return { item, year, score: titleScore(cleanQuery, item.trackName) };
        }).filter(x => x.score >= 0.72 && yearMatches(queryYear, x.year))
          .sort((a, b) => {
            const aYear = queryYear && a.year === queryYear ? 1 : 0;
            const bYear = queryYear && b.year === queryYear ? 1 : 0;
            return bYear - aYear || b.score - a.score;
          });
        for (const { item, score } of matches) add(normalized("iTunes", item.trackId, "movie", item.trackName,
          (item.artworkUrl600 || item.artworkUrl100 || "").replace(/\d+x\d+bb/, "600x900bb"),
          item.releaseDate || "", item.longDescription || "", score));
      } catch (error) { recordSourceError(diagnostics, "iTunes", error); }
    }
    if (!results.length) {
      try { for (const item of await wikipediaCovers(cleanQuery, "movie", diagnostics)) add(item); } catch (error) { recordSourceError(diagnostics, "Wikipedia movie", error); }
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
