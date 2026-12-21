import test from "node:test";
import assert from "node:assert/strict";
import { chooseAutoProvider, requestAimiChat } from "../lib/ai-provider-router.js";

test("routes ordinary chat and writing to AimiChat", () => {
  assert.equal(chooseAutoProvider("Translate this paragraph into Swahili."), "aimichat");
  assert.equal(chooseAutoProvider("Write a friendly birthday message."), "aimichat");
});

test("keeps coding, research, tools and security on the configured primary provider", () => {
  assert.equal(chooseAutoProvider("Debug this Rust program."), "primary");
  assert.equal(chooseAutoProvider("Find the latest news and cite your sources."), "primary");
  assert.equal(chooseAutoProvider("Search for a browser connector and run the tool."), "primary");
  assert.equal(chooseAutoProvider("Review this API for security vulnerabilities."), "primary");
});

test("routes long prompts to the primary provider", () => {
  assert.equal(chooseAutoProvider("a".repeat(6501)), "primary");
});

test("AimiChat adapter sends a Bearer key and reads OpenAI-compatible content", async () => {
  const originalFetch = globalThis.fetch;
  let received;
  globalThis.fetch = async (url, init) => {
    received = { url: String(url), init };
    return new Response(JSON.stringify({
      model: "aimichat-test-model",
      choices: [{ message: { content: "Jibu la majaribio." } }],
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  try {
    const result = await requestAimiChat({
      prompt: "Habari",
      apiKey: "test-secret",
    });
    assert.equal(received.url, "https://aimichat.app/v1/chat/completions");
    assert.equal(received.init.headers.Authorization, "Bearer test-secret");
    assert.equal(result.provider, "aimichat");
    assert.equal(result.model, "aimichat-test-model");
    assert.equal(result.reply, "Jibu la majaribio.");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
