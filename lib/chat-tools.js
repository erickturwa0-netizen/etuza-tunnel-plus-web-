import { lookup } from "node:dns/promises";
import { randomUUID } from "node:crypto";
import { RequestQueue } from "@crawlee/core";
import net from "node:net";
import { CheerioCrawler } from "@crawlee/cheerio";
import { chromium } from "playwright-core";

const MAX_TEXT = 7000;
const TIMEOUT_MS = 12000;

function cleanText(value, limit = MAX_TEXT) {
  return String(value || "").replace(/\s+/g, " ").trim().slice(0, limit);
}

function decodeEntities(value) {
  return String(value || "")
    .replace(/&amp;/g, "&").replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)));
}

function stripHtml(html) {
  return decodeEntities(String(html || "")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")).trim();
}

function isPublicIp(address) {
  const version = net.isIP(address);
  if (version === 4) {
    const p = address.split(".").map(Number);
    const [a, b] = p;
    if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    if (a === 198 && (b === 18 || b === 19)) return false;
    if (a === 192 && (b === 0 || b === 2)) return false;
    if (a === 198 && b === 51) return false;
    if (a === 203 && b === 0) return false;
    return true;
  }
  if (version === 6) {
    const normalized = address.toLowerCase();
    if (normalized.startsWith("::ffff:")) {
      const mapped = normalized.slice(7);
      if (net.isIP(mapped) === 4) return isPublicIp(mapped);
    }
    if (normalized === "::" || normalized === "::1" ||
        normalized.startsWith("fc") || normalized.startsWith("fd") ||
        normalized.startsWith("fe8") || normalized.startsWith("fe9") ||
        normalized.startsWith("fea") || normalized.startsWith("feb") ||
        normalized.startsWith("::ffff:127.") ||
        normalized.startsWith("::ffff:10.") ||
        normalized.startsWith("::ffff:192.168.")) return false;
    return true;
  }
  return false;
}

async function validatePublicUrl(raw) {
  let url;
  try { url = new URL(String(raw || "")); } catch { throw new Error("URL si sahihi."); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("URL lazima iwe HTTP(S) ya umma bila credentials.");
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host || host === "localhost" || host.endsWith(".localhost") ||
      host.endsWith(".local") || host.endsWith(".internal") ||
      host.endsWith(".test") || host.endsWith(".invalid")) {
    throw new Error("Private/local hostnames haziruhusiwi.");
  }
  const literal = net.isIP(host);
  const addresses = literal ? [{ address: host }] : await lookup(host, { all: true, verbatim: true });
  if (!addresses.length || addresses.some(item => !isPublicIp(item.address))) {
    throw new Error("URL inaelekeza kwenye IP isiyo ya public; imezuiwa kwa usalama.");
  }
  return { url, addresses };
}

async function readLimitedBody(response, maxBytes = 600000) {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      try { await reader.cancel(); } catch { /* Ignore cancellation errors. */ }
      throw new Error("Jibu la tovuti limezidi 600 KB.");
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

async function fetchPublicUrl(raw, accept = "text/html,application/json,text/plain;q=0.9,*/*;q=0.5") {
  let current = String(raw || "");
  for (let redirect = 0; redirect <= 3; redirect += 1) {
    const checked = await validatePublicUrl(current);
    const response = await fetch(checked.url, {
      method: "GET",
      redirect: "manual",
      headers: {
        Accept: accept,
        "User-Agent": "ETUZA-AI-Research/1.0 (+https://etuza-tunnel-plus-web.vercel.app)",
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      if (!location || redirect === 3) throw new Error("Redirect nyingi au Location haipo.");
      current = new URL(location, checked.url).toString();
      continue;
    }
    const declared = Number(response.headers.get("content-length") || 0);
    if (declared > 600000) throw new Error("Jibu la tovuti limezidi 600 KB.");
    const text = await readLimitedBody(response, 600000);
    return { response, text, url: checked.url.toString() };
  }
  throw new Error("Imeshindikana kufuata URL.");
}

async function webSearch(query) {
  const q = cleanText(query, 300);
  if (q.length < 2) throw new Error("Andika maneno ya kutafuta.");
  const braveKey = process.env.BRAVE_SEARCH_API_KEY;
  if (braveKey) {
    const url = new URL("https://api.search.brave.com/res/v1/web/search");
    url.searchParams.set("q", q);
    url.searchParams.set("count", "8");
    const response = await fetch(url, {
      headers: { "X-Subscription-Token": braveKey, Accept: "application/json" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) throw new Error("Brave Search HTTP " + response.status);
    const data = await response.json();
    return (data.web?.results || []).slice(0, 8).map(item =>
      ({ title: cleanText(item.title, 240), url: String(item.url || ""), snippet: cleanText(item.description, 700), published: item.age || item.page_age || null })
    );
  }
  const url = new URL("https://html.duckduckgo.com/html/");
  url.searchParams.set("q", q);
  const response = await fetch(url, {
    headers: { Accept: "text/html", "User-Agent": "Mozilla/5.0 (compatible; ETUZA-AI/1.0)" },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) throw new Error("Web search HTTP " + response.status);
  const html = await response.text();
  const results = [];
  const pattern = /<a[^>]+class=["'][^"']*result__a[^"']*["'][^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let match;
  while ((match = pattern.exec(html)) && results.length < 8) {
    let target = decodeEntities(match[1]);
    try {
      const parsed = new URL(target, "https://duckduckgo.com");
      const redirected = parsed.searchParams.get("uddg");
      if (redirected) target = decodeURIComponent(redirected);
    } catch { /* Keep the original result URL. */ }
    if (!/^https?:\/\//i.test(target)) continue;
    const title = cleanText(stripHtml(match[2]), 240);
    const after = html.slice(pattern.lastIndex, pattern.lastIndex + 1800);
    const snippetMatch = /class=["'][^"']*result__snippet[^"']*["'][^>]*>([\s\S]*?)<\/[^>]+>/i.exec(after);
    results.push({ title, url: target, snippet: cleanText(stripHtml(snippetMatch?.[1] || ""), 700), published: null });
  }
  if (!results.length) throw new Error("Search provider haikurudisha matokeo yanayosomeka. Jaribu tena au weka BRAVE_SEARCH_API_KEY.");
  return results;
}

async function githubSearch(query) {
  const q = cleanText(query, 300);
  if (q.length < 2) throw new Error("Andika jina au mada ya GitHub.");
  const url = new URL("https://api.github.com/search/repositories");
  url.searchParams.set("q", q);
  url.searchParams.set("sort", "stars");
  url.searchParams.set("per_page", "8");
  const headers = { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "ETUZA-AI" };
  if (process.env.GITHUB_TOKEN) headers.Authorization = "Bearer " + process.env.GITHUB_TOKEN;
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!response.ok) throw new Error("GitHub Search HTTP " + response.status);
  const data = await response.json();
  return (data.items || []).slice(0, 8).map(item => ({
    name: String(item.full_name || ""),
    url: String(item.html_url || ""),
    description: cleanText(item.description || "", 500),
    stars: Number(item.stargazers_count || 0),
    language: item.language || null,
    updated_at: item.updated_at || null,
  }));
}

async function fetchWebpage(url) {
  const { response, text, url: finalUrl } = await fetchPublicUrl(url);
  const type = response.headers.get("content-type") || "";
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(text);
  const body = type.includes("html") ? stripHtml(text) : cleanText(text, MAX_TEXT);
  return {
    url: finalUrl,
    status: response.status,
    content_type: type,
    title: cleanText(stripHtml(titleMatch?.[1] || ""), 240),
    content: cleanText(body, MAX_TEXT),
  };
}

async function apiGet(url) {
  const { response, text, url: finalUrl } = await fetchPublicUrl(url, "application/json,text/plain,*/*");
  return {
    url: finalUrl,
    status: response.status,
    ok: response.ok,
    content_type: response.headers.get("content-type") || "",
    body: cleanText(text, MAX_TEXT),
  };
}


async function firecrawlScrape(raw) {
  const { url } = await validatePublicUrl(raw);
  const headers = { "Content-Type": "application/json", Accept: "application/json" };
  const key = process.env.FIRECRAWL_API_KEY;
  if (key) headers.Authorization = "Bearer " + key;
  const response = await fetch("https://api.firecrawl.dev/v2/scrape", {
    method: "POST",
    headers,
    body: JSON.stringify({
      url: url.toString(),
      formats: ["markdown"],
      onlyMainContent: true,
      timeout: 20000,
    }),
    signal: AbortSignal.timeout(28000),
  });
  const rawBody = await readLimitedBody(response, 600000);
  let payload;
  try { payload = JSON.parse(rawBody); } catch { throw new Error("Firecrawl imerudisha JSON isiyosomeka."); }
  if (!response.ok || payload?.success === false) {
    throw new Error("Firecrawl scrape HTTP " + response.status + ": " + cleanText(payload?.error || payload?.message || rawBody, 300));
  }
  const data = payload?.data || payload;
  const markdown = typeof data?.markdown === "string" ? data.markdown : "";
  if (!markdown.trim()) throw new Error("Firecrawl haikurudisha markdown inayosomeka.");
  return {
    provider: "Firecrawl",
    url: data?.metadata?.sourceURL || data?.metadata?.url || url.toString(),
    title: cleanText(data?.metadata?.title || "", 240),
    content: markdown.slice(0, MAX_TEXT),
  };
}

async function crawlWebsite(raw, maxPages = 6) {
  const checked = await validatePublicUrl(raw);
  const startUrl = checked.url;
  const allowedHost = startUrl.hostname.toLowerCase();
  const limit = Math.max(1, Math.min(8, Number.isInteger(Number(maxPages)) ? Number(maxPages) : 6));
  const pages = [];
  const requestQueue = await RequestQueue.open({ name: "etuza-crawl-" + randomUUID() });
  const safeHttpClient = {
    async sendRequest(request, options = {}) {
      const target = await validatePublicUrl(request.url);
      if (target.url.hostname.toLowerCase() !== allowedHost) {
        throw new Error("Crawlee imezuiwa kuondoka kwenye domain ya mwanzo.");
      }
      // Manual redirects prevent a public page from redirecting the crawler to a private IP.
      const safeRequest = new Request(target.url.toString(), {
        method: request.method || "GET",
        headers: request.headers,
        redirect: "manual",
        signal: options.signal,
      });
      return fetch(safeRequest);
    },
  };
  const crawler = new CheerioCrawler({
    requestManager: requestQueue,
    httpClient: safeHttpClient,
    respectRobotsTxtFile: true,
    maxRequestsPerCrawl: limit,
    maxConcurrency: 2,
    maxRequestRetries: 1,
    navigationTimeoutSecs: 15,
    requestHandlerTimeoutSecs: 12,
    preNavigationHooks: [
      async ({ request }) => {
        const target = await validatePublicUrl(request.url);
        if (target.url.hostname.toLowerCase() !== allowedHost) {
          throw new Error("Crawlee imezuiwa kuondoka kwenye domain ya mwanzo.");
        }
      },
    ],
    async requestHandler({ request, response, $ , enqueueLinks }) {
      const loaded = new URL(request.url);
      if (loaded.hostname.toLowerCase() !== allowedHost) return;
      const status = Number(response?.status || 0);
      const title = cleanText($("title").first().text(), 240);
      const text = cleanText($("body").text(), 1800);
      if (status >= 200 && status < 300 && text) {
        pages.push({ url: request.url, title, status, content: text });
      }
      if (status >= 200 && status < 300) {
        await enqueueLinks({ strategy: "same-domain" });
      }
    },
  });
  try {
    await crawler.run([startUrl.toString()]);
  } finally {
    await crawler.teardown().catch(() => {});
    await requestQueue.drop().catch(() => {});
  }
  return { provider: "Crawlee", start_url: startUrl.toString(), pages: pages.slice(0, limit) };
}

async function playwrightScrape(raw) {
  const { url } = await validatePublicUrl(raw);
  const endpoint = process.env.PLAYWRIGHT_CDP_URL || process.env.BROWSERLESS_WS_ENDPOINT;
  if (!endpoint) {
    throw new Error("Playwright remote browser haijaunganishwa. Weka PLAYWRIGHT_CDP_URL kwenye Vercel environment variables; kwa browser inayoonekana tumia Browser Agent ndani ya chat.");
  }
  let browser;
  try {
    browser = await chromium.connectOverCDP(endpoint, { timeout: 12000 });
    const context = browser.contexts()[0] || await browser.newContext();
    const page = await context.newPage();
    let requestCount = 0;
    await page.route("**/*", async (route) => {
      requestCount += 1;
      if (requestCount > 100) {
        await route.abort("blockedbyclient");
        return;
      }
      const target = route.request().url();
      if (!/^https?:/i.test(target)) {
        await route.continue();
        return;
      }
      try {
        await validatePublicUrl(target);
        await route.continue();
      } catch {
        await route.abort("blockedbyclient");
      }
    });
    await page.goto(url.toString(), { waitUntil: "domcontentloaded", timeout: 18000 });
    const result = await page.evaluate(() => ({
      title: document.title || "",
      text: document.body?.innerText || "",
      url: location.href,
    }));
    await page.close();
    return {
      provider: "Playwright",
      url: result.url,
      title: cleanText(result.title, 240),
      content: cleanText(result.text, MAX_TEXT),
    };
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
}

async function dnsLookup(hostname) {
  const host = cleanText(hostname, 253).replace(/^https?:\/\//i, "").split("/")[0].split(":")[0];
  if (!host || host.includes("@") || host === "localhost" || net.isIP(host) && !isPublicIp(host)) {
    throw new Error("Domain si sahihi au ni private.");
  }
  const addresses = await lookup(host, { all: true, verbatim: true });
  if (!addresses.length || addresses.some(item => !isPublicIp(item.address))) {
    throw new Error("DNS target ina private/internal IP; imezuiwa kwa usalama.");
  }
  return addresses.map(item => ({ address: item.address, family: item.family }));
}

function tcpConnect(host, port, timeout = 1400) {
  return new Promise(resolve => {
    const socket = net.createConnection({ host, port });
    let settled = false;
    const finish = open => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(timeout);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

async function portScan(args, authorization = {}) {
  const target = cleanText(args.target, 253).toLowerCase();
  const scope = cleanText(authorization.authorizedScope, 253).toLowerCase();
  if (authorization.authorizationConfirmed !== true || !scope || target !== scope) {
    throw new Error("AUTHORIZED_SCOPE_REQUIRED: thibitisha umiliki/ruhusa na uweke target ileile kwenye sehemu ya scope.");
  }
  const ports = Array.isArray(args.ports) ? [...new Set(args.ports.map(Number))] : [];
  if (!target || !ports.length || ports.length > 16 || ports.some(port => !Number.isInteger(port) || port < 1 || port > 65535)) {
    throw new Error("Port scan inaruhusu host moja na port 1–16 tu (1–65535).");
  }
  const addresses = net.isIP(target) ? [{ address: target }] : await lookup(target, { all: true, verbatim: true });
  if (!addresses.length || addresses.some(item => !isPublicIp(item.address))) {
    throw new Error("Target lazima itatue kwenye public IP pekee; private/internal targets zimezuiwa.");
  }
  const address = addresses[0].address;
  const results = [];
  for (const port of ports) {
    const open = await tcpConnect(address, port);
    results.push({ port, state: open ? "open" : "closed_or_filtered" });
  }
  return { target, resolved_ip: address, results };
}

export async function runChatTool(tool, args = {}, authorization = {}) {
  const started = Date.now();
  const reason = cleanText(args.reason, 300);
  try {
    let data;
    if (tool === "web_search") data = await webSearch(args.query || args.search_query);
    else if (tool === "github_search") data = await githubSearch(args.query);
    else if (tool === "fetch_webpage") data = await fetchWebpage(args.url);
    else if (tool === "firecrawl_scrape") data = await firecrawlScrape(args.url);
    else if (tool === "crawl_website") data = await crawlWebsite(args.url, args.maxPages);
    else if (tool === "playwright_scrape") data = await playwrightScrape(args.url);
    else if (tool === "api_get") data = await apiGet(args.url);
    else if (tool === "dns_lookup") data = await dnsLookup(args.hostname || args.domain);
    else if (tool === "port_scan") data = await portScan(args, authorization);
    else throw new Error("Tool haijaungwa mkono: " + String(tool).slice(0, 80));
    return { tool, reason, success: true, exitCode: 0, stdout: JSON.stringify(data).slice(0, MAX_TEXT), stderr: "", durationMs: Date.now() - started };
  } catch (error) {
    return { tool, reason, success: false, exitCode: 1, stdout: "", stderr: cleanText(error?.message || "Tool failed", 1200), durationMs: Date.now() - started };
  }
}

export const chatToolNames = ["web_search", "github_search", "fetch_webpage", "firecrawl_scrape", "crawl_website", "playwright_scrape", "api_get", "dns_lookup", "port_scan"];
