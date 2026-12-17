import express, { Router } from "express";
import { createHmac, timingSafeEqual } from "node:crypto";
import { Prisma, PrismaClient, Provider } from "@prisma/client";
import { runWithRedisLease, type RedisLeaseClient } from "../email/distributed-lease.js";
import { decryptWebhookCredential } from "./webhook-credentials.js";
import { downloadTelegramAttachment, extractTelegramFile, removeTelegramAttachment, type TelegramMessage } from "./telegram-media.js";
import { answerTelegramCallbackQuery } from "./telegram-bot.js";

type TelegramInbound = {
  updateId: number;
  chatId: string;
  messageId: number;
  externalMessageId?: string;
  edited?: boolean;
  callbackData?: string;
  callbackQueryId?: string;
  senderId: string;
  senderName?: string;
  text?: string;
  timestamp: Date;
  attachment?: { fileId: string; fileUniqueId: string; fileName: string; mimeType?: string; byteSize?: number };
};

export function normalizeTelegramUpdate(payload: unknown): TelegramInbound | undefined {
  if (typeof payload !== "object" || payload === null) return undefined;
  const update = payload as {
    update_id?: number;
    message?: TelegramMessage;
    channel_post?: TelegramMessage;
    edited_message?: TelegramMessage;
    edited_channel_post?: TelegramMessage;
    callback_query?: {
      id?: string;
      data?: string;
      from?: { id?: number; first_name?: string; last_name?: string; username?: string };
      message?: TelegramMessage;
    };
  };
  const callback = update.callback_query;
  const message = update.message ?? update.channel_post ?? update.edited_message ?? update.edited_channel_post ?? callback?.message;
  if (!Number.isSafeInteger(update.update_id) || !message ||
      !Number.isSafeInteger(message.message_id) || !Number.isFinite(message.date) ||
      message.chat?.id === undefined) return undefined;
  const timestamp = callback ? new Date() : new Date(message.date! * 1000);
  if (Number.isNaN(timestamp.getTime())) return undefined;
  const sender = callback?.from ?? message.from;
  const senderName = [sender?.first_name, sender?.last_name].filter(Boolean).join(" ") ||
    (sender?.username ? "@" + sender.username : undefined) || message.sender_chat?.title || message.chat?.title;
  return {
    updateId: update.update_id!,
    chatId: String(message.chat.id),
    messageId: message.message_id!,
    externalMessageId: callback?.id ? "callback:" + callback.id : undefined,
    edited: Boolean(update.edited_message || update.edited_channel_post),
    callbackData: typeof callback?.data === "string" ? callback.data : undefined,
    callbackQueryId: typeof callback?.id === "string" ? callback.id : undefined,
    senderId: String(sender?.id ?? message.sender_chat?.id ?? message.chat.id),
    senderName,
    text: typeof message.text === "string" ? message.text : typeof message.caption === "string" ? message.caption : undefined,
    timestamp,
    attachment: extractTelegramFile(message as unknown as Parameters<typeof extractTelegramFile>[0]),
  };
}

/** Computes a stable rotating offset so repeatedly failing old receipts cannot starve later Telegram updates. */
export function getTelegramWebhookRecoveryBatchOffset(
  now: Date,
  dueCount: number,
  batchSize: number,
  pollIntervalMs: number,
): number {
  if (!Number.isSafeInteger(dueCount) || dueCount <= batchSize || batchSize <= 0 || pollIntervalMs <= 0) return 0;
  return (Math.floor(now.getTime() / pollIntervalMs) * batchSize) % dueCount;
}

function secretFromCipher(cipher: Uint8Array | null): string {
  if (!cipher) throw new Error("Telegram webhook secret is not configured");
  return decryptWebhookCredential(cipher);
}

function validSecret(supplied: string | undefined, expected: string): boolean {
  if (!supplied || !expected) return false;
  const a = Buffer.from(supplied);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function processTelegramWebhookReceipt(prisma: PrismaClient, receiptId: string): Promise<void> {
  const receipt = await prisma.providerEvent.findUnique({ where: { id: receiptId } });
  if (!receipt || receipt.provider !== Provider.TELEGRAM || receipt.processedAt) return;
  const payload = receipt.payload as unknown as TelegramInbound;
  if (!receipt.channelAccountId || !payload || typeof payload.chatId !== "string" ||
      typeof payload.senderId !== "string" || !Number.isSafeInteger(payload.messageId)) {
    throw new Error("Telegram webhook receipt is incomplete");
  }
  const timestamp = new Date(payload.timestamp);
  if (Number.isNaN(timestamp.getTime())) throw new Error("Telegram webhook timestamp is invalid");

  const account = await prisma.channelAccount.findFirst({
    where: { id: receipt.channelAccountId, provider: Provider.TELEGRAM, status: "CONNECTED" },
    select: { id: true, credential: { select: { accessTokenCipher: true } } },
  });
  if (!account) throw new Error("Telegram bot account is not connected");
  let downloaded: { storageKey: string; byteSize: number } | undefined;
  let botToken: string | undefined;
  if (payload.attachment || payload.callbackQueryId) {
    const tokenCipher = account.credential?.accessTokenCipher;
    if (!tokenCipher && payload.attachment) throw new Error("Telegram bot token is unavailable for media download");
    if (tokenCipher) botToken = decryptWebhookCredential(tokenCipher);
  }
  if (payload.callbackQueryId && botToken) {
    await answerTelegramCallbackQuery({ token: botToken, callbackQueryId: payload.callbackQueryId })
      .catch((error) => console.warn("Could not acknowledge Telegram callback query", error));
  }
  if (payload.attachment && botToken) {
    downloaded = await downloadTelegramAttachment(botToken, payload.attachment);
  }

  let attachmentPersisted = false;
  try {
    await prisma.$transaction(async (tx) => {
    const conversation = await tx.conversation.upsert({
      where: { channelAccountId_externalThreadId: { channelAccountId: account.id, externalThreadId: payload.chatId } },
      create: {
        channelAccountId: account.id,
        externalThreadId: payload.chatId,
        participantSummary: [{ externalId: payload.senderId, displayName: payload.senderName }] as Prisma.InputJsonValue,
        lastMessageAt: timestamp,
      },
      update: payload.edited ? {} : { lastMessageAt: timestamp },
      select: { id: true },
    });
    const existing = await tx.message.findUnique({
      where: { conversationId_externalMessageId: {
        conversationId: conversation.id, externalMessageId: payload.externalMessageId ?? String(payload.messageId),
      } },
      select: { id: true },
    });
    if (existing && payload.edited) {
      await tx.message.update({
        where: { id: existing.id },
        data: {
          textBody: payload.text,
          receivedAt: timestamp,
          metadata: { updateId: payload.updateId, edited: true } as Prisma.InputJsonValue,
        },
      });
    } else if (!existing) {
      const savedMessage = await tx.message.create({
        data: {
          conversationId: conversation.id,
          externalMessageId: payload.externalMessageId ?? String(payload.messageId),
          direction: "INBOUND",
          senderExternalId: payload.senderId,
          senderDisplayName: payload.senderName,
          textBody: payload.callbackQueryId ? (payload.callbackData ?? "[Callback query]") : payload.text,
          receivedAt: timestamp,
          metadata: {
            updateId: payload.updateId,
            messageType: payload.callbackQueryId ? "callback_query" : payload.attachment ? "attachment" : payload.text === undefined ? "non_text" : "text",
            ...(payload.callbackQueryId ? { callbackQueryId: payload.callbackQueryId, callbackData: payload.callbackData } : {}),
          },
        },
        select: { id: true },
      });
      if (payload.attachment && downloaded) {
        await tx.messageAttachment.create({
          data: {
            messageId: savedMessage.id,
            fileName: payload.attachment.fileName,
            mimeType: payload.attachment.mimeType,
            byteSize: BigInt(downloaded.byteSize),
            providerFileId: payload.attachment.fileId,
            storageKey: downloaded.storageKey,
          },
        });
        attachmentPersisted = true;
      }
      await tx.conversation.update({ where: { id: conversation.id }, data: { unreadCount: { increment: 1 } } });
    }
      await tx.providerEvent.update({ where: { id: receipt.id }, data: { processedAt: new Date(), processingError: null } });
    });
  } catch (error) {
    // A live webhook and the recovery worker can race on the same durable
    // receipt. If the other transaction won the message uniqueness race and
    // committed the receipt, treat this attempt as successfully processed.
    const isUniqueConflict = typeof error === "object" && error !== null && "code" in error && error.code === "P2002";
    if (isUniqueConflict) {
      const latestReceipt = await prisma.providerEvent.findUnique({
        where: { id: receipt.id },
        select: { processedAt: true },
      }).catch(() => null);
      if (latestReceipt?.processedAt) {
        if (downloaded) await removeTelegramAttachment(downloaded.storageKey).catch(() => undefined);
        return;
      }
    }
    if (downloaded) await removeTelegramAttachment(downloaded.storageKey).catch(() => undefined);
    throw error;
  }
  if (downloaded && !attachmentPersisted) {
    await removeTelegramAttachment(downloaded.storageKey).catch(() => undefined);
  }
}

export function createTelegramWebhookRouter(prisma: PrismaClient): Router {
  const router = Router();
  router.post("/webhooks/telegram/:botId", express.raw({ type: "application/json", limit: "1mb" }), async (request, response) => {
    const botId = String(request.params.botId);
    const account = await prisma.channelAccount.findFirst({
      where: { provider: Provider.TELEGRAM, externalAccountId: botId, status: "CONNECTED" },
      select: { id: true, credential: { select: { secretCipher: true } } },
    });
    if (!account) { response.status(404).json({ error: "Telegram bot is not connected" }); return; }
    let expected: string;
    try { expected = secretFromCipher(account.credential?.secretCipher ?? null); }
    catch { response.status(503).json({ error: "Telegram webhook is not configured" }); return; }
    if (!validSecret(request.header("x-telegram-bot-api-secret-token"), expected)) {
      response.status(401).json({ error: "Invalid Telegram webhook secret" });
      return;
    }

    const rawBody = Buffer.isBuffer(request.body) ? request.body : Buffer.from([]);
    let body: unknown;
    try { body = JSON.parse(rawBody.toString("utf8")); }
    catch { response.status(400).json({ error: "Invalid Telegram update JSON" }); return; }
    const update = normalizeTelegramUpdate(body);
    if (!update) { response.status(200).json({ received: true, ignored: true }); return; }

    const eventId = botId + ":" + update.updateId;
    let receiptId: string;
    try {
      const receipt = await prisma.providerEvent.create({
        data: {
          provider: Provider.TELEGRAM,
          externalEventId: eventId,
          channelAccountId: account.id,
          eventType: update.callbackQueryId ? "callback_query.received" : update.edited ? "message.edited" : "message.received",
          payload: update as unknown as Prisma.InputJsonValue,
        },
        select: { id: true },
      });
      receiptId = receipt.id;
    } catch (error) {
      if (typeof error === "object" && error !== null && "code" in error && error.code === "P2002") {
        const prior = await prisma.providerEvent.findUnique({
          where: { provider_externalEventId: { provider: Provider.TELEGRAM, externalEventId: eventId } },
          select: { id: true, processedAt: true },
        });
        if (!prior || prior.processedAt) {
          response.status(200).json({ received: true, duplicate: true });
          return;
        }
        receiptId = prior.id;
      } else {
        throw error;
      }
    }
    try {
      await processTelegramWebhookReceipt(prisma, receiptId);
      response.status(200).json({ received: true });
    } catch (error) {
      await prisma.providerEvent.updateMany({
        where: { id: receiptId, processedAt: null },
        data: { processingError: error instanceof Error ? error.message.slice(0, 500) : "Telegram update processing failed" },
      });
      response.status(503).json({ error: "Telegram update processing failed; retry later" });
    }
  });
  return router;
}

type RecoveryOptions = { batchSize?: number; minimumAgeMs?: number; pollIntervalMs?: number; now?: () => Date; leaseClient?: RedisLeaseClient };
export async function recoverUnprocessedTelegramWebhooks(
  prisma: PrismaClient,
  options: RecoveryOptions = {},
): Promise<{ examined: number; recovered: number; failed: number }> {
  const batchSize = Math.min(Math.max(options.batchSize ?? 25, 1), 100);
  const minimumAgeMs = Math.max(options.minimumAgeMs ?? 30_000, 0);
  const now = (options.now ?? (() => new Date()))();
  const where = {
    provider: Provider.TELEGRAM,
    processedAt: null,
    channelAccountId: { not: null },
    eventType: { in: ["message.received", "message.edited", "callback_query.received"] },
    receivedAt: { lt: new Date(now.getTime() - minimumAgeMs) },
  };
  const dueCount = await prisma.providerEvent.count({ where });
  if (dueCount === 0) return { examined: 0, recovered: 0, failed: 0 };
  const pollIntervalMs = Math.max(options.pollIntervalMs ?? 30_000, 5_000);
  const offset = getTelegramWebhookRecoveryBatchOffset(now, dueCount, batchSize, pollIntervalMs);
  const receipts = await prisma.providerEvent.findMany({
    where,
    orderBy: [{ receivedAt: "asc" }, { id: "asc" }],
    skip: offset,
    take: batchSize,
    select: { id: true },
  });
  let recovered = 0;
  let failed = 0;
  for (const receipt of receipts) {
    try {
      await processTelegramWebhookReceipt(prisma, receipt.id);
      recovered += 1;
    } catch (error) {
      failed += 1;
      await prisma.providerEvent.updateMany({
        where: { id: receipt.id, processedAt: null },
        data: { processingError: error instanceof Error ? error.message.slice(0, 500) : "Telegram recovery failed" },
      }).catch(() => undefined);
    }
  }
  return { examined: receipts.length, recovered, failed };
}

export function startTelegramWebhookRecoveryWorker(
  prisma: PrismaClient,
  options: RecoveryOptions = {},
): () => Promise<void> {
  const interval = Math.max(options.pollIntervalMs ?? 30_000, 5_000);
  let stopped = false;
  let polling = false;
  let resolveIdle: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const poll = async () => {
    if (stopped) return;
    polling = true;
    try {
      const recover = async () => {
        const result = await recoverUnprocessedTelegramWebhooks(prisma, options);
        if (result.examined) console.info("Telegram webhook recovery batch", result);
      };
      if (options.leaseClient) {
        await runWithRedisLease(options.leaseClient, "webhook-recovery:telegram", recover);
      } else {
        await recover();
      }
    } catch (error) {
      console.error("Telegram webhook recovery worker failed", error);
    } finally {
      polling = false;
      resolveIdle?.();
      resolveIdle = undefined;
      if (!stopped) { timer = setTimeout(() => void poll(), interval); timer.unref?.(); }
    }
  };
  void poll();
  return async () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    if (polling) await new Promise<void>((resolve) => { resolveIdle = resolve; });
  };
}
