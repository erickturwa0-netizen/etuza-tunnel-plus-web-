const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/**
 * Resolve the server-side remote CDP browser. Obscura is preferred when
 * configured; its bearer token must never leave the server.
 */
export function getRemoteBrowserConfig(env = process.env) {
  const obscuraEndpoint = String(env.OBSCURA_CDP_URL || "").trim();
  if (obscuraEndpoint) {
    let parsed;
    try {
      parsed = new URL(obscuraEndpoint);
    } catch {
      throw new Error("OBSCURA_CDP_URL si URL halali ya WebSocket.");
    }
    if (!["ws:", "wss:"].includes(parsed.protocol) ||
        parsed.username || parsed.password || parsed.hash) {
      throw new Error("OBSCURA_CDP_URL lazima iwe ws:// au wss:// bila credentials.");
    }
    if (parsed.protocol === "ws:" && !LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
      throw new Error("Obscura ya mbali lazima itumie wss:// ili CDP isisafirishwe bila TLS.");
    }
    const token = String(env.OBSCURA_CDP_TOKEN || "");
    if (Buffer.byteLength(token, "utf8") < 32) {
      throw new Error("OBSCURA_CDP_TOKEN inahitajika na lazima iwe na angalau bytes 32.");
    }
    return {
      endpoint: parsed.toString(),
      headers: { Authorization: "Bearer " + token },
      provider: "Obscura",
    };
  }

  const endpoint = String(env.PLAYWRIGHT_CDP_URL || env.BROWSERLESS_WS_ENDPOINT || "").trim();
  if (!endpoint) {
    throw new Error("Remote browser haijaunganishwa. Weka OBSCURA_CDP_URL na OBSCURA_CDP_TOKEN, au tumia PLAYWRIGHT_CDP_URL.");
  }
  return { endpoint, headers: undefined, provider: "Playwright" };
}
