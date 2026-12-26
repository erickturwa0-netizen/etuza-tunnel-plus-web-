import test from "node:test";
import assert from "node:assert/strict";
import { runChatTool, chatToolNames } from "../lib/chat-tools.js";

test("native chat tool catalog exposes web, GitHub, API and network tools", () => {
  assert.deepEqual(chatToolNames, [
    "web_search", "github_search", "fetch_webpage", "firecrawl_scrape", "crawl_website", "playwright_scrape", "api_get", "dns_lookup", "port_scan",
  ]);
});

test("web search rejects an empty query without network access", async () => {
  const result = await runChatTool("web_search", { query: " " });
  assert.equal(result.success, false);
  assert.match(result.stderr, /maneno ya kutafuta/i);
});

test("webpage reader blocks localhost before making a request", async () => {
  const result = await runChatTool("fetch_webpage", { url: "http://127.0.0.1:8080/admin" });
  assert.equal(result.success, false);
  assert.match(result.stderr, /public|private|local/i);
});

test("API GET blocks private IP destinations", async () => {
  const result = await runChatTool("api_get", { url: "http://192.168.1.1/api" });
  assert.equal(result.success, false);
  assert.match(result.stderr, /public|private|URL/i);
});

test("port scan refuses to run without exact user-confirmed scope", async () => {
  const result = await runChatTool("port_scan", {
    target: "example.com",
    ports: [80, 443],
  });
  assert.equal(result.success, false);
  assert.match(result.stderr, /AUTHORIZED_SCOPE_REQUIRED/);
});

test("port scan refuses a target that differs from the confirmed scope", async () => {
  const result = await runChatTool("port_scan", {
    target: "other.example",
    ports: [80],
  }, {
    authorizedScope: "example.com",
    authorizationConfirmed: true,
  });
  assert.equal(result.success, false);
  assert.match(result.stderr, /AUTHORIZED_SCOPE_REQUIRED/);
});

test("unknown tools are rejected", async () => {
  const result = await runChatTool("run_shell", { command: "id" });
  assert.equal(result.success, false);
  assert.match(result.stderr, /Tool haijaungwa mkono/);
});
