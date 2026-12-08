import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { UnipileMessagingAdapter } from "../src/channels/unipile-adapter.js";
import type { ConnectedAccount } from "../src/channels/adapter.js";

const account: ConnectedAccount = {
  provider: "whatsapp",
  externalAccountId: "acc_test",
  capabilities: ["list_conversations", "read_messages", "send_messages"],
};

describe("UnipileMessagingAdapter", () => {
  it("lists chats and normalizes participants", async () => {
    process.env.UNIPILE_DSN = "api.unipile.com";
    process.env.UNIPILE_ACCESS_TOKEN = "test-key";
    const adapter = new UnipileMessagingAdapter("whatsapp", account, account.capabilities, async (input, init) => {
      assert.equal(String(input), "https://api.unipile.com/v2/acc_test/chats?limit=20");
      assert.equal(new Headers(init?.headers).get("X-API-KEY"), "test-key");
      assert.equal(init?.redirect, "error");
      assert.ok(init?.signal, "Unipile messaging requests must have a timeout");
      return new Response(JSON.stringify({
        items: [{
          id: "chat-1",
          name: "Conversation",
          last_message_at: "2026-12-01T10:00:00.000Z",
          user: { provider_id: "user-1", name: "Sam" },
        }],
        next_cursor: "next-page",
      }), { status: 200 });
    });
    const result = await adapter.listConversations({ account, limit: 20 });
    assert.equal(result.items[0]?.externalThreadId, "chat-1");
    assert.equal(result.items[0]?.participants?.[0]?.displayName, "Sam");
    assert.equal(result.nextCursor, "next-page");
  });

  it("sends a message to an existing chat", async () => {
    process.env.UNIPILE_DSN = "api.unipile.com";
    process.env.UNIPILE_ACCESS_TOKEN = "test-key";
    let sentText = "";
    let idempotencyHeader = "";
    const adapter = new UnipileMessagingAdapter("whatsapp", account, account.capabilities, async (input, init) => {
      assert.equal(String(input), "https://api.unipile.com/v2/acc_test/chats/chat-1/messages/send");
      sentText = JSON.parse(String(init?.body)).text;
      idempotencyHeader = new Headers(init?.headers).get("Idempotency-Key") ?? "";
      return new Response(JSON.stringify({ id: "message-1" }), { status: 200 });
    });
    const result = await adapter.sendMessage({
      account,
      externalThreadId: "chat-1",
      recipient: "",
      text: "Hello",
      idempotencyKey: "send-key-1",
    });
    assert.equal(sentText, "Hello");
    assert.equal(idempotencyHeader, "send-key-1");
    assert.equal(result.externalMessageId, "message-1");
  });
});
