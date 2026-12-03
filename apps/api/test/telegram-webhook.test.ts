import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { normalizeTelegramUpdate } from "../src/channels/telegram-webhook.js";
import { setTelegramWebhook } from "../src/channels/telegram-bot.js";

describe("Telegram webhook handling", () => {
  it("normalizes a private chat message update", () => {
    const update = normalizeTelegramUpdate({
      update_id: 445,
      message: {
        message_id: 21,
        date: 1_765_000_000,
        text: "Hi there",
        chat: { id: 123456 },
        from: { id: 654321, first_name: "Asha", last_name: "K" },
      },
    });
    assert.ok(update);
    assert.equal(update.updateId, 445);
    assert.equal(update.chatId, "123456");
    assert.equal(update.messageId, 21);
    assert.equal(update.senderId, "654321");
    assert.equal(update.senderName, "Asha K");
    assert.equal(update.text, "Hi there");
  });

  it("normalizes channel posts that have no human sender", () => {
    const update = normalizeTelegramUpdate({
      update_id: 446,
      channel_post: {
        message_id: 22,
        date: 1_765_000_001,
        text: "Channel announcement",
        chat: { id: -100123456, title: "Updates" },
        sender_chat: { id: -100123456, title: "Updates" },
      },
    });
    assert.ok(update);
    assert.equal(update.chatId, "-100123456");
    assert.equal(update.senderId, "-100123456");
    assert.equal(update.senderName, "Updates");
    assert.equal(update.text, "Channel announcement");
  });

  it("ignores updates without a message and rejects malformed message data", () => {
    assert.equal(normalizeTelegramUpdate({ update_id: 1, edited_message: {} }), undefined);
    assert.equal(normalizeTelegramUpdate({
      update_id: 2, message: { message_id: 1, date: "bad", chat: { id: 2 }, from: { id: 3 } },
    }), undefined);
  });

  it("registers a webhook with the Telegram secret token header configuration", async () => {
    let body: Record<string, unknown> = {};
    await setTelegramWebhook({
      token: "123456:abcdefghijklmnopqrstuvwxyz",
      url: "https://api.example.test/api/v1/webhooks/telegram/123456",
      secretToken: "A".repeat(43),
    }, async (_input, init) => {
      body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
    });
    assert.equal(body.url, "https://api.example.test/api/v1/webhooks/telegram/123456");
    assert.equal(body.secret_token, "A".repeat(43));
    assert.deepEqual(body.allowed_updates, ["message", "channel_post"]);
  });

  it("requires HTTPS for webhook registration", async () => {
    await assert.rejects(() => setTelegramWebhook({
      token: "123456:abcdefghijklmnopqrstuvwxyz",
      url: "http://api.example.test/webhook",
      secretToken: "A".repeat(43),
    }), /must use HTTPS/);
  });
});
