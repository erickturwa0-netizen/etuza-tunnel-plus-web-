import test from "node:test";
import assert from "node:assert/strict";
import { chooseAutoProvider } from "../lib/ai-provider-router.js";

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
