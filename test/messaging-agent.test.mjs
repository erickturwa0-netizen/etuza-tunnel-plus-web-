import test from "node:test";
import assert from "node:assert/strict";
import { validateAction } from "../lib/messaging-agent.js";

test("Telegram inbox read is read-only", () => {
  const action = validateAction({
    platform: "telegram",
    operation: "list_chats",
    arguments: { limit: 50 },
  });
  assert.equal(action?.requiresConfirmation, false);
});

test("profile reads are read-only", () => {
  const action = validateAction({
    platform: "whatsapp",
    operation: "get_profile",
    arguments: {},
  });
  assert.equal(action?.requiresConfirmation, false);
});

test("sending a Telegram message requires confirmation", () => {
  const action = validateAction({
    platform: "telegram",
    operation: "send_message",
    arguments: { peer: "@example_user", message: "Hello" },
  });
  assert.equal(action?.requiresConfirmation, true);
});

test("marking messages as read requires confirmation", () => {
  const action = validateAction({
    platform: "whatsapp",
    operation: "mark_read",
    arguments: { chat: "+255700000000", messageId: "m-1" },
  });
  assert.equal(action?.requiresConfirmation, true);
});

test("WhatsApp group rename requires a known group identifier", () => {
  assert.equal(validateAction({
    platform: "whatsapp",
    operation: "rename_group",
    arguments: { title: "New name" },
  }), null);
});

test("message send is rejected when target or content is missing", () => {
  assert.equal(validateAction({
    platform: "telegram",
    operation: "send_message",
    arguments: { message: "Hello" },
  }), null);
});

test("unregistered account operations are rejected", () => {
  assert.equal(validateAction({
    platform: "whatsapp",
    operation: "export_all_private_sessions",
    arguments: {},
  }), null);
});

test("profile-photo updates are writes, not silent actions", () => {
  const action = validateAction({
    platform: "telegram",
    operation: "update_profile_picture",
    arguments: {},
  });
  assert.equal(action?.requiresConfirmation, true);
});

test("WhatsApp live inbox list is read-only", () => {
  const action = validateAction({
    platform: "whatsapp",
    operation: "list_chats",
    arguments: {},
  });
  assert.equal(action?.requiresConfirmation, false);
});

test("WhatsApp live chat read requires an exact target but no write confirmation", () => {
  const action = validateAction({
    platform: "whatsapp",
    operation: "read_chat",
    arguments: { chat: "120363000000000@g.us", limit: 30 },
  });
  assert.equal(action?.requiresConfirmation, false);
  assert.equal(validateAction({
    platform: "whatsapp",
    operation: "read_chat",
    arguments: {},
  }), null);
});

test("WhatsApp live contact lookup is read-only", () => {
  const action = validateAction({
    platform: "whatsapp",
    operation: "get_contacts",
    arguments: { query: "Asha" },
  });
  assert.equal(action?.requiresConfirmation, false);
});


test("WhatsApp chat list is a read-only account action", () => {
  const action = validateAction({
    platform: "whatsapp",
    operation: "list_chats",
    arguments: { limit: 50 },
  });
  assert.equal(action?.requiresConfirmation, false);
});

test("WhatsApp recent chat read requires an explicit chat", () => {
  const invalid = validateAction({
    platform: "whatsapp",
    operation: "read_chat",
    arguments: { limit: 30 },
  });
  const valid = validateAction({
    platform: "whatsapp",
    operation: "read_chat",
    arguments: { chat: "1234567890@s.whatsapp.net", limit: 30 },
  });
  assert.equal(invalid, null);
  assert.equal(valid?.requiresConfirmation, false);
});

test("WhatsApp contact lookup is read-only", () => {
  const action = validateAction({
    platform: "whatsapp",
    operation: "get_contacts",
    arguments: { query: "Alice" },
  });
  assert.equal(action?.requiresConfirmation, false);
});
