import { ProviderRateLimitError, readProviderResponseBody } from "../email/http-response.js";

const TELEGRAM_RESPONSE_LIMIT = 1024 * 1024;

export interface TelegramBotProfile {
  id: number;
  is_bot: boolean;
  first_name: string;
  username?: string;
}

export interface TelegramSendResult {
  externalMessageId: string;
  acceptedAt: Date;
}

async function telegramRequest<T>(
  token: string,
  method: string,
  body: Record<string, unknown>,
  fetcher: typeof fetch = fetch,
): Promise<T> {
  const response = await fetcher(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    redirect: "error",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await readProviderResponseBody(response, TELEGRAM_RESPONSE_LIMIT);
  const data = text ? JSON.parse(text) as { ok?: boolean; result?: T; description?: string; parameters?: { retry_after?: number } } : {};
  if (response.status === 429) {
    const bodyRetryAfter = data.parameters?.retry_after;
    const retryAfter = response.headers.get("retry-after") ?? (typeof bodyRetryAfter === "number" && Number.isFinite(bodyRetryAfter) && bodyRetryAfter >= 0 ? String(bodyRetryAfter) : null);
    throw new ProviderRateLimitError("Telegram", retryAfter, data.description ?? text.slice(0, 300));
  }
  if (!response.ok || data.ok !== true || data.result === undefined) {
    throw new Error(`Telegram Bot API ${response.status}: ${data.description ?? text.slice(0, 300)}`);
  }
  return data.result;
}

export async function getTelegramBotProfile(
  token: string,
  fetcher: typeof fetch = fetch,
): Promise<TelegramBotProfile> {
  if (!token.trim() || token.length > 512) throw new Error("A valid Telegram bot token is required");
  const result = await telegramRequest<TelegramBotProfile>(token, "getMe", {}, fetcher);
  if (!result.is_bot || !Number.isSafeInteger(result.id)) throw new Error("Telegram token did not identify a bot");
  return result;
}

/** Sends a plain text message through the official Telegram Bot API. */
export async function sendTelegramText(
  input: { token: string; chatId: string; text: string },
  fetcher: typeof fetch = fetch,
): Promise<TelegramSendResult> {
  if (!input.chatId.trim() || input.chatId.length > 128) throw new Error("A Telegram chat ID is required");
  if (!input.text.trim() || input.text.length > 4096) throw new Error("Telegram text must contain between 1 and 4096 characters");
  const result = await telegramRequest<{ message_id: number }>(
    input.token,
    "sendMessage",
    { chat_id: input.chatId, text: input.text },
    fetcher,
  );
  if (!Number.isSafeInteger(result.message_id)) throw new Error("Telegram response did not include a message ID");
  return { externalMessageId: String(result.message_id), acceptedAt: new Date() };
}


/** Acknowledges an inline keyboard callback so Telegram can dismiss its loading indicator. */
export async function answerTelegramCallbackQuery(
  input: { token: string; callbackQueryId: string },
  fetcher: typeof fetch = fetch,
): Promise<void> {
  if (!input.callbackQueryId.trim() || input.callbackQueryId.length > 256) {
    throw new Error("A valid Telegram callback query ID is required");
  }
  await telegramRequest<boolean>(input.token, "answerCallbackQuery", {
    callback_query_id: input.callbackQueryId,
  }, fetcher);
}

/** Registers an HTTPS webhook and a per-bot secret header with Telegram. */
export async function setTelegramWebhook(
  input: { token: string; url: string; secretToken: string },
  fetcher: typeof fetch = fetch,
): Promise<void> {
  const url = new URL(input.url);
  if (url.protocol !== "https:") throw new Error("Telegram webhook URL must use HTTPS");
  if (!/^[A-Za-z0-9_-]{1,256}$/.test(input.secretToken)) throw new Error("Telegram webhook secret token is invalid");
  await telegramRequest<boolean>(input.token, "setWebhook", {
    url: url.toString(),
    secret_token: input.secretToken,
    allowed_updates: ["message", "channel_post", "edited_message", "edited_channel_post", "callback_query"],
    drop_pending_updates: false,
  }, fetcher);
}
