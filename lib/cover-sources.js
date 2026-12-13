async function getJson(url) {
  const response = await fetch(url, {
    headers: { Accept: "application/json", "User-Agent": "ETUZA-HUB/1.0 (cover lookup)" },
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error("Cover source returned " + response.status);
  return response.json();
}

function normalized(source, id, mediaType, title, posterUrl, releaseDate = "", overview = "") {
  if (!posterUrl || !title || !/^https:\/\//i.test(posterUrl)) return null;
  return { id, mediaType, title, posterUrl, releaseDate, overview, source };
}

export async function searchCovers(query, category = "movie") {
  const results = [];
  const seen = new Set();
  const add = item => {
    if (!item) return;
    const key = item.posterUrl.toLowerCase();
    if (!seen.has(key)) { seen.add(key); results.push(item); }
  };
  const cleanQuery = String(query || "").trim().slice(0, 120);
  if (cleanQuery.length < 2) return results;

  const lookupWikipedia = async mediaType => {
    const page = encodeURIComponent(cleanQuery.replace(/\s+/g, "_"));
    const data = await getJson("https://en.wikipedia.org/api/rest_v1/page/summary/" + page);
    add(normalized("Wikipedia", data.title || cleanQuery, mediaType, data.title || cleanQuery,
      data.originalimage?.source || data.thumbnail?.source, "", data.extract || ""));
  };

  if (category === "tv_series") {
    let imdbId = /^tt\d+$/i.test(cleanQuery) ? cleanQuery : "";
    try {
      const url = new URL("https://api.tvmaze.com/search/shows");
      url.searchParams.set("q", cleanQuery);
      const data = await getJson(url);
      for (const entry of data || []) {
        const show = entry.show || {};
        if (!imdbId && show.externals?.imdb) imdbId = show.externals.imdb;
        add(normalized("TVmaze", show.id, "tv", show.name,
          show.image?.original || show.image?.medium, show.premiered || "",
          show.summary?.replace(/<[^>]*>/g, "") || ""));
      }
    } catch { /* Try the next provider. */ }
    try { await lookupWikipedia("tv"); } catch { /* Optional fallback. */ }
    if (imdbId) {
      try {
        const data = await getJson("https://v3-cinemeta.strem.io/meta/series/" + encodeURIComponent(imdbId) + ".json");
        const meta = data.meta || {};
        add(normalized("Cinemeta", imdbId, "tv", meta.name || cleanQuery,
          meta.poster, meta.year ? String(meta.year) : "", meta.description || ""));
      } catch { /* Optional fallback. */ }
    }
  } else if (category === "anime") {
    try {
      const url = new URL("https://api.jikan.moe/v4/anime");
      url.searchParams.set("q", cleanQuery);
      url.searchParams.set("limit", "5");
      const data = await getJson(url);
      for (const anime of data.data || []) {
        add(normalized("Jikan", anime.mal_id, "anime", anime.title,
          anime.images?.jpg?.large_image_url || anime.images?.jpg?.image_url,
          anime.year ? String(anime.year) : "", anime.synopsis || ""));
      }
    } catch { /* Try Wikipedia if Jikan is unavailable. */ }
    try { await lookupWikipedia("anime"); } catch { /* No cover found. */ }
  } else {
    // Movie order: iTunes first, then Wikipedia, then Cinemeta when an IMDb ID is supplied.
    try {
      const url = new URL("https://itunes.apple.com/search");
      url.searchParams.set("term", cleanQuery);
      url.searchParams.set("entity", "movie");
      url.searchParams.set("limit", "5");
      const data = await getJson(url);
      for (const item of data.results || []) {
        const artwork = item.artworkUrl600 || item.artworkUrl100 || "";
        add(normalized("iTunes", item.trackId, "movie", item.trackName,
          artwork.replace(/\d+x\d+bb/, "600x900bb"), item.releaseDate || "", item.longDescription || ""));
      }
    } catch { /* Try the next provider. */ }
    try { await lookupWikipedia("movie"); } catch { /* Try Cinemeta if possible. */ }
    const imdbId = /^tt\d+$/i.test(cleanQuery) ? cleanQuery : "";
    if (imdbId) {
      try {
        const data = await getJson("https://v3-cinemeta.strem.io/meta/movie/" + encodeURIComponent(imdbId) + ".json");
        const meta = data.meta || {};
        add(normalized("Cinemeta", imdbId, "movie", meta.name || cleanQuery,
          meta.poster, meta.year ? String(meta.year) : "", meta.description || ""));
      } catch { /* No further movie provider. */ }
    }
  }
  return results.slice(0, 15);
}

export async function findCover(query, category = "movie") {
  const results = await searchCovers(query, category);
  return results[0] || null;
}
