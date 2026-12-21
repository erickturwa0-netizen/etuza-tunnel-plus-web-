import test from "node:test";
import assert from "node:assert/strict";
import {
  chooseAutomaticProvider,
  isAimiProviderEnabled,
  parseAimiResponse,
  requestAimiChat,
  runProviderFallback,
} from "../lib/ai-provider-routing.js";

const configuredEnv = {
  AIMICHAT_ENABLED: "true",
  AIMI_BEARER_TOKEN: "header.eyJzdWIiOiJ1c2VyLXRlc3QifQ.signature",
};

test("Aimi is opt-in and requires server-side authentication", () => {
  assert.equal(isAimiProviderEnabled({ AIMI_BEARER_TOKEN: "token" }), false);
  assert.equal(isAimiProviderEnabled({ AIMICHAT_ENABLED: "true" }), false);
  assert.equal(isAimiProviderEnabled(configuredEnv), true);
});

test("automatic router sends ordinary chat and translation to Aimi", () => {
  assert.equal(chooseAutomaticProvider({ prompt: "Translate this paragraph into Swahili.", aimiEnabled: true }), "aimichat");
  assert.equal(chooseAutomaticProvider({ prompt: "Write a friendly birthday message.", aimiEnabled: true }), "aimichat");
  assert.equal(chooseAutomaticProvider({ prompt: "Nieleze maana ya urafiki.", aimiEnabled: true }), "aimichat");
});

test("automatic router keeps code, research, fresh information, tools and security on primary", () => {
  for (const prompt of [
    "Debug this Rust program.",
    "Find the latest news and cite your sources.",
    "Search for a browser connector and run the tool.",
    "Review this API for security vulnerabilities.",
    "Tafiti habari za leo na vyanzo.",
    "Kokotoa wastani wa jedwali hili.",
  ]) {
    assert.equal(chooseAutomaticProvider({ prompt, aimiEnabled: true }), "primary", prompt);
  }
});

test("images, disabled routing, and long prompts stay on primary", () => {
  assert.equal(chooseAutomaticProvider({ prompt: "Describe this photo", aimiEnabled: true, hasImages: true }), "primary");
  assert.equal(chooseAutomaticProvider({ prompt: "Hello", aimiEnabled: true, autoRoutingEnabled: false }), "primary");
  assert.equal(chooseAutomaticProvider({ prompt: "a".repeat(6501), aimiEnabled: true }), "primary");
});

test("provider chain retries the alternate provider after a failure", async () => {
  const calls = [];
  const result = await runProviderFallback({
    preferredProvider: "aimichat",
    availableProviders: ["aimichat", "primary"],
    invoke: async (provider) => {
      calls.push(provider);
      if (provider === "aimichat") throw new Error("AIMICHAT_HTTP_503");
      return { model: "primary-model", reply: "Fallback response." };
    },
  });
  assert.deepEqual(calls, ["aimichat", "primary"]);
  assert.equal(result.success, true);
  assert.equal(result.provider, "primary");
  assert.equal(result.reply, "Fallback response.");
  assert.deepEqual(result.attempts.map((item) => item.status), ["error", "success"]);
});

test("fallback can be disabled", async () => {
  let calls = 0;
  const result = await runProviderFallback({
    preferredProvider: "primary",
    availableProviders: ["primary", "aimichat"],
    allowFallback: false,
    invoke: async () => { calls += 1; throw new Error("failed"); },
  });
  assert.equal(calls, 1);
  assert.equal(result.success, false);
  assert.equal(result.attempts.length, 1);
});

test("Aimi SSE parser collects streamed deltas", () => {
  const raw = [
    'data: {"choices":[{"delta":{"content":"Habari "}}]}',
    'data: {"choices":[{"delta":{"content":"ETUZA."}}]}',
    "data: [DONE]",
  ].join("\n");
  assert.equal(parseAimiResponse(raw), "Habari ETUZA.");
});

test("Aimi adapter sends the bearer token in a POST header and parses JSON reply", async () => {
  const originalNow = Date.now;
  let received;
  try {
    Date.now = () => 123456789;
    const result = await requestAimiChat({
      prompt: "Habari",
      env: { ...configuredEnv },
      fetchImpl: async (url, init) => {
        received = { url: String(url), init };
        return new Response(JSON.stringify({ choices: [{ message: { content: "Jibu la majaribio." } }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    });
    assert.equal(received.url, "https://aimichat.app/api/chat-v2");
    assert.equal(received.init.method, "POST");
    assert.equal(received.init.headers.Authorization, "Bearer " + configuredEnv.AIMI_BEARER_TOKEN);
    assert.equal(received.init.headers.Accept, "text/event-stream, application/json");
    assert.equal(result.provider, "aimichat");
    assert.equal(result.model, "claude-4.5-sonnet");
    assert.equal(result.reply, "Jibu la majaribio.");
  } finally {
    Date.now = originalNow;
  }
});
