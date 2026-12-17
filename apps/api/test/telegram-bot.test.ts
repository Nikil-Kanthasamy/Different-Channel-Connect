import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { getTelegramBotProfile, sendTelegramText } from "../src/channels/telegram-bot.js";

describe("Telegram Bot API client", () => {
  it("verifies a bot token using getMe", async () => {
    let requested = "";
    const profile = await getTelegramBotProfile("123456:abcdefghijklmnopqrstuvwxyz", async (input) => {
      requested = String(input);
      return new Response(JSON.stringify({
        ok: true,
        result: { id: 123456, is_bot: true, first_name: "Support", username: "support_bot" },
      }), { status: 200 });
    });
    assert.match(requested, /getMe$/);
    assert.equal(profile.username, "support_bot");
  });

  it("rejects tokens that do not resolve to a bot", async () => {
    await assert.rejects(
      () => getTelegramBotProfile("123456:abcdefghijklmnopqrstuvwxyz", async () =>
        new Response(JSON.stringify({ ok: true, result: { id: 12, is_bot: false, first_name: "Person" } }), { status: 200 })),
      /did not identify a bot/,
    );
  });

  it("sends text to a Telegram chat and returns its message ID", async () => {
    let requestBody: Record<string, unknown> = {};
    const result = await sendTelegramText({
      token: "123456:abcdefghijklmnopqrstuvwxyz",
      chatId: "987654321",
      text: "Hello from our connector",
    }, async (_input, init) => {
      assert.ok(init?.signal, "Telegram requests must have a bounded timeout");
      assert.equal(init?.redirect, "error");
      requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(JSON.stringify({ ok: true, result: { message_id: 77 } }), { status: 200 });
    });
    assert.equal(requestBody.chat_id, "987654321");
    assert.equal(requestBody.text, "Hello from our connector");
    assert.equal(result.externalMessageId, "77");
  });

  it("surfaces Telegram API errors without exposing the bot token", async () => {
    await assert.rejects(
      () => sendTelegramText({
        token: "123456:abcdefghijklmnopqrstuvwxyz", chatId: "987654321", text: "Hello",
      }, async () => new Response(JSON.stringify({
        ok: false, description: "Forbidden: bot was blocked by the user",
      }), { status: 403 })),
      /Telegram Bot API 403: Forbidden/,
    );
  });

  it("validates chat IDs and text length before making a request", async () => {
    await assert.rejects(() => sendTelegramText({
      token: "token", chatId: " ", text: "hello",
    }), /chat ID is required/);
    await assert.rejects(() => sendTelegramText({
      token: "token", chatId: "123", text: "x".repeat(4097),
    }), /between 1 and 4096/);
  });
  it("cancels provider response streams that exceed 1024 * 1024 bytes", async () => {
    let cancelled = false;
    const oversized = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode("x".repeat(1024 * 1024+1))); },
      cancel() { cancelled = true; },
    });
    await assert.rejects(() => getTelegramBotProfile("123456:abcdefghijklmnopqrstuvwxyz", async () => new Response(oversized)), /size limit/);
    assert.equal(cancelled, true);
  });
  it("uses Telegram's retry_after body field when a 429 has no header", async () => {
    await assert.rejects(() => sendTelegramText({ token: "123456:abcdefghijklmnopqrstuvwxyz", chatId: "987654321", text: "hello" }, async () =>
      new Response(JSON.stringify({ ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 37 } }), { status: 429 })),
    (error: unknown) => error instanceof Error && error.name === "ProviderRateLimitError" && "retryAfterMs" in error && error.retryAfterMs === 37_000);
  });

});