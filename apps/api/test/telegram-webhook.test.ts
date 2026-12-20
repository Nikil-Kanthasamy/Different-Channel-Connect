import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { getTelegramWebhookRecoveryBatchOffset, normalizeTelegramUpdate, processTelegramWebhookReceipt, recoverUnprocessedTelegramWebhooks } from "../src/channels/telegram-webhook.js";
import { answerTelegramCallbackQuery, setTelegramWebhook } from "../src/channels/telegram-bot.js";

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

  it("normalizes edited messages and edited channel posts", () => {
    const edited = normalizeTelegramUpdate({
      update_id: 447,
      edited_message: {
        message_id: 23, date: 1_765_000_002, text: "Corrected text",
        chat: { id: 123456 }, from: { id: 654321, first_name: "Asha" },
      },
    });
    assert.ok(edited);
    assert.equal(edited.edited, true);
    assert.equal(edited.messageId, 23);
    assert.equal(edited.text, "Corrected text");

    const channelEdit = normalizeTelegramUpdate({
      update_id: 448,
      edited_channel_post: {
        message_id: 24, date: 1_765_000_003, text: "Updated notice",
        chat: { id: -100123456, title: "Updates" },
      },
    });
    assert.ok(channelEdit);
    assert.equal(channelEdit.edited, true);
    assert.equal(channelEdit.senderName, "Updates");
  });

  it("normalizes callback queries with a chat message and preserves callback data", () => {
    const callback = normalizeTelegramUpdate({
      update_id: 449,
      callback_query: {
        id: "callback-unique-1",
        data: "approve:42",
        from: { id: 654321, first_name: "Asha" },
        message: {
          message_id: 25, date: 1_765_000_004, text: "Choose an action",
          chat: { id: 123456 },
        },
      },
    });
    assert.ok(callback);
    assert.equal(callback.callbackQueryId, "callback-unique-1");
    assert.equal(callback.externalMessageId, "callback:callback-unique-1");
    assert.equal(callback.callbackData, "approve:42");
    assert.equal(callback.senderId, "654321");
    assert.equal(callback.text, "Choose an action");
  });

  it("ignores updates without a message and rejects malformed message data", () => {
    assert.equal(normalizeTelegramUpdate({ update_id: 1, edited_message: {} }), undefined);
    assert.equal(normalizeTelegramUpdate({
      update_id: 2, message: { message_id: 1, date: "bad", chat: { id: 2 }, from: { id: 3 } },
    }), undefined);
  });

  it("applies edited Telegram updates to the existing message without incrementing unread count", async () => {
    const timestamp = new Date("2026-12-05T12:00:00.000Z");
    let messageUpdate: Record<string, unknown> | undefined;
    let unreadUpdates = 0;
    const tx = {
      conversation: {
        upsert: async () => ({ id: "conversation-1" }),
        update: async () => { unreadUpdates++; return {}; },
      },
      message: {
        findUnique: async () => ({ id: "message-1" }),
        update: async (args: { data: Record<string, unknown> }) => { messageUpdate = args.data; return {}; },
        create: async () => { throw new Error("edited message must not be recreated"); },
      },
      providerEvent: { update: async () => ({}) },
    };
    const prisma = {
      providerEvent: {
        findUnique: async () => ({
          id: "receipt-1", provider: "TELEGRAM", processedAt: null, channelAccountId: "account-1",
          payload: {
            updateId: 90, chatId: "chat-1", messageId: 12, senderId: "user-1",
            text: "corrected text", timestamp, edited: true,
          },
        }),
      },
      channelAccount: {
        findFirst: async () => ({ id: "account-1", credential: null }),
      },
      $transaction: async (callback: (value: typeof tx) => Promise<unknown>) => callback(tx),
    } as never;
    await processTelegramWebhookReceipt(prisma, "receipt-1");
    assert.equal(messageUpdate?.textBody, "corrected text");
    assert.deepEqual(messageUpdate?.metadata, { updateId: 90, edited: true });
    assert.equal(unreadUpdates, 0);
  });

  it("stores callback-query interactions under a distinct external message identity", async () => {
    const timestamp = new Date("2026-12-05T12:00:00.000Z");
    let messageCreate: Record<string, unknown> | undefined;
    const tx = {
      conversation: {
        upsert: async () => ({ id: "conversation-1" }),
        update: async () => ({}),
      },
      message: {
        findUnique: async () => null,
        update: async () => { throw new Error("callback should be a new interaction"); },
        create: async (args: { data: Record<string, unknown> }) => { messageCreate = args.data; return { id: "callback-message-1" }; },
      },
      providerEvent: { update: async () => ({}) },
    };
    const prisma = {
      providerEvent: {
        findUnique: async () => ({
          id: "receipt-2", provider: "TELEGRAM", processedAt: null, channelAccountId: "account-1",
          payload: {
            updateId: 91, chatId: "chat-1", messageId: 12,
            externalMessageId: "callback:query-1", callbackQueryId: "query-1",
            callbackData: "approve:42", senderId: "user-1",
            text: "Prompt", timestamp,
          },
        }),
      },
      channelAccount: {
        findFirst: async () => ({ id: "account-1", credential: null }),
      },
      $transaction: async (callback: (value: typeof tx) => Promise<unknown>) => callback(tx),
    } as never;
    await processTelegramWebhookReceipt(prisma, "receipt-2");
    assert.equal(messageCreate?.externalMessageId, "callback:query-1");
    assert.equal(messageCreate?.textBody, "approve:42");
    assert.deepEqual(messageCreate?.metadata, {
      updateId: 91, messageType: "callback_query", callbackQueryId: "query-1", callbackData: "approve:42",
    });
  });

  it("treats a concurrent receipt uniqueness race as success when the winning transaction processed it", async () => {
    let receiptReads = 0;
    const prisma = {
      providerEvent: {
        findUnique: async () => {
          receiptReads += 1;
          if (receiptReads === 1) {
            return {
              id: "receipt-race", provider: "TELEGRAM", processedAt: null, channelAccountId: "account-1",
              payload: {
                updateId: 92, chatId: "chat-1", messageId: 13, senderId: "user-1",
                text: "hello", timestamp: new Date("2026-12-05T12:00:00.000Z"),
              },
            };
          }
          return { processedAt: new Date("2026-12-05T12:00:01.000Z") };
        },
      },
      channelAccount: {
        findFirst: async () => ({ id: "account-1", credential: null }),
      },
      $transaction: async () => {
        throw Object.assign(new Error("unique constraint race"), { code: "P2002" });
      },
    } as never;

    await assert.doesNotReject(() => processTelegramWebhookReceipt(prisma, "receipt-race"));
    assert.equal(receiptReads, 2);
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
    assert.deepEqual(body.allowed_updates, ["message", "channel_post", "edited_message", "edited_channel_post", "callback_query"]);
  });

  it("acknowledges Telegram callback queries through the Bot API", async () => {
    let requestUrl = "";
    let body: Record<string, unknown> = {};
    await answerTelegramCallbackQuery({
      token: "123456:abcdefghijklmnopqrstuvwxyz",
      callbackQueryId: "callback-query-1",
    }, async (url, init) => {
      requestUrl = String(url);
      body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(JSON.stringify({ ok: true, result: true }));
    });
    assert.equal(requestUrl, "https://api.telegram.org/bot123456:abcdefghijklmnopqrstuvwxyz/answerCallbackQuery");
    assert.deepEqual(body, { callback_query_id: "callback-query-1" });
  });

  it("requires HTTPS for webhook registration", async () => {
    await assert.rejects(() => setTelegramWebhook({
      token: "123456:abcdefghijklmnopqrstuvwxyz",
      url: "http://api.example.test/webhook",
      secretToken: "A".repeat(43),
    }), /must use HTTPS/);
  });
});

describe("Telegram webhook recovery query isolation", () => {
  it("selects only native Telegram receipt event types and rotates fairly through pending batches", async () => {
    const now = new Date("2026-12-17T00:00:00.000Z");
    let query: Record<string, unknown> | undefined;
    const prisma = {
      providerEvent: {
        count: async () => 250,
        findMany: async (args: Record<string, unknown>) => { query = args; return []; },
      },
    } as never;
    const result = await recoverUnprocessedTelegramWebhooks(prisma, { now: () => now });
    assert.deepEqual(result, { examined: 0, recovered: 0, failed: 0 });
    assert.deepEqual((query?.where as Record<string, unknown>)?.eventType, {
      in: ["message.received", "message.edited", "callback_query.received"],
    });
    assert.deepEqual(query?.orderBy, [{ receivedAt: "asc" }, { id: "asc" }]);
    assert.equal(query?.take, 25);
    assert.equal(query?.skip, getTelegramWebhookRecoveryBatchOffset(now, 250, 25, 30_000));
    assert.deepEqual(
      [0, 1, 2, 3, 4, 5].map((tick) => getTelegramWebhookRecoveryBatchOffset(new Date(tick * 30_000), 250, 25, 30_000)),
      [0, 25, 50, 75, 100, 125],
    );
    assert.equal(getTelegramWebhookRecoveryBatchOffset(now, 25, 25, 30_000), 0);
    assert.equal(getTelegramWebhookRecoveryBatchOffset(now, 0, 25, 30_000), 0);
  });
});
