import test from "node:test";
import assert from "node:assert/strict";
import { getRemoteBrowserConfig } from "../lib/obscura-config.js";

const token = "a".repeat(32);

test("Obscura config returns CDP endpoint and bearer header", () => {
  const config = getRemoteBrowserConfig({
    OBSCURA_CDP_URL: "wss://browser.example.com/devtools/browser",
    OBSCURA_CDP_TOKEN: token,
    PLAYWRIGHT_CDP_URL: "ws://legacy.example.com",
  });
  assert.equal(config.provider, "Obscura");
  assert.equal(config.endpoint, "wss://browser.example.com/devtools/browser");
  assert.deepEqual(config.headers, { Authorization: "Bearer " + token });
});

test("Obscura requires a strong server-side bearer token", () => {
  assert.throws(
    () => getRemoteBrowserConfig({ OBSCURA_CDP_URL: "wss://browser.example.com", OBSCURA_CDP_TOKEN: "short" }),
    /bytes 32/i,
  );
});

test("Obscura rejects unencrypted remote WebSocket connections", () => {
  assert.throws(
    () => getRemoteBrowserConfig({ OBSCURA_CDP_URL: "ws://browser.example.com", OBSCURA_CDP_TOKEN: token }),
    /wss/i,
  );
});

test("Obscura rejects URL credentials", () => {
  assert.throws(
    () => getRemoteBrowserConfig({ OBSCURA_CDP_URL: "wss://user:pass@browser.example.com", OBSCURA_CDP_TOKEN: token }),
    /credentials/i,
  );
});

test("loopback WebSocket is allowed for local development", () => {
  const config = getRemoteBrowserConfig({
    OBSCURA_CDP_URL: "ws://127.0.0.1:9222",
    OBSCURA_CDP_TOKEN: token,
  });
  assert.equal(config.provider, "Obscura");
  assert.equal(config.endpoint, "ws://127.0.0.1:9222/");
});

test("existing Playwright CDP endpoint remains a fallback", () => {
  const config = getRemoteBrowserConfig({ PLAYWRIGHT_CDP_URL: "ws://browserless.example.com" });
  assert.equal(config.provider, "Playwright");
  assert.equal(config.endpoint, "ws://browserless.example.com");
  assert.equal(config.headers, undefined);
});

test("Browserless fallback remains supported", () => {
  const config = getRemoteBrowserConfig({ BROWSERLESS_WS_ENDPOINT: "wss://browserless.example.com" });
  assert.equal(config.provider, "Playwright");
});

test("remote browser must be configured", () => {
  assert.throws(() => getRemoteBrowserConfig({}), /haijaunganishwa/i);
});
