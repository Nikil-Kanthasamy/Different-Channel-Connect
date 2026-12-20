import { Prisma, PrismaClient, Provider } from "@prisma/client";
import { runWithRedisLease, type RedisLeaseClient } from "../email/distributed-lease.js";
import { decryptWebhookCredential } from "./webhook-credentials.js";
import {
  canApplyWhatsAppStatusAtSameTimestamp,
  whatsappDeliveryStatusTimestampWhere,
  whatsappMessageStatusTimestampWhere,
} from "./whatsapp-status-order.js";
import { downloadWhatsAppAttachment, removeWhatsAppAttachment, type WhatsAppMediaDescriptor } from "./whatsapp-media.js";

type RecoveryOptions = {
  batchSize?: number;
  minimumAgeMs?: number;
  pollIntervalMs?: number;
  now?: () => Date;
  leaseClient?: RedisLeaseClient;
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function asDate(value: unknown): Date | undefined {
  const date = value instanceof Date ? value : typeof value === "string" ? new Date(value) : undefined;
  return date && !Number.isNaN(date.getTime()) ? date : undefined;
}

/** Replays durable WhatsApp webhook receipts using the same database idempotency keys. */
export async function recoverUnprocessedWhatsAppWebhooks(
  prisma: PrismaClient,
  options: RecoveryOptions = {},
): Promise<{ examined: number; recovered: number; failed: number }> {
  const batchSize = Math.min(Math.max(options.batchSize ?? 25, 1), 100);
  const minimumAgeMs = Math.max(options.minimumAgeMs ?? 30_000, 0);
  const now = (options.now ?? (() => new Date()))();
  const where = {
    provider: Provider.WHATSAPP,
    processedAt: null,
    channelAccountId: { not: null },
    eventType: { in: ["message.received", "message.status"] },
    receivedAt: { lt: new Date(now.getTime() - minimumAgeMs) },
  };
  const dueCount = await prisma.providerEvent.count({ where });
  if (dueCount === 0) return { examined: 0, recovered: 0, failed: 0 };
  const pollIntervalMs = Math.max(options.pollIntervalMs ?? 30_000, 5_000);
  // Rotate through pending receipts so a repeatedly failing oldest batch cannot starve later events.
  const offset = dueCount > batchSize
    ? (Math.floor(now.getTime() / pollIntervalMs) * batchSize) % dueCount
    : 0;
  const receipts = await prisma.providerEvent.findMany({
    where,
    orderBy: [{ receivedAt: "asc" }, { id: "asc" }],
    skip: offset,
    take: batchSize,
  });
  let recovered = 0;
  let failed = 0;

  for (const receipt of receipts) {
    try {
      const payload = asRecord(receipt.payload);
      if (!payload || !receipt.channelAccountId) throw new Error("Webhook receipt payload is invalid");
      let downloaded: Awaited<ReturnType<typeof downloadWhatsAppAttachment>> | undefined;
      let attachmentPersisted = false;
      if (receipt.eventType === "message.received" && typeof payload.attachment === "object" && payload.attachment !== null) {
        const attachment = payload.attachment as Partial<WhatsAppMediaDescriptor>;
        if (typeof attachment.mediaId !== "string" || typeof attachment.fileName !== "string") {
          throw new Error("WhatsApp media receipt is incomplete");
        }
        const mediaAccount = await prisma.channelAccount.findFirst({
          where: { id: receipt.channelAccountId, provider: Provider.WHATSAPP, status: "CONNECTED" },
          select: { credential: { select: { accessTokenCipher: true } } },
        });
        const cipher = mediaAccount?.credential?.accessTokenCipher;
        if (!cipher) throw new Error("WhatsApp access token is unavailable for media recovery");
        const accessToken = decryptWebhookCredential(cipher);
        downloaded = await downloadWhatsAppAttachment(accessToken, attachment as WhatsAppMediaDescriptor);
      }
      try {
      await prisma.$transaction(async (tx) => {
        const account = await tx.channelAccount.findFirst({
          where: { id: receipt.channelAccountId!, provider: Provider.WHATSAPP, status: "CONNECTED" },
          select: { id: true },
        });
        if (!account) throw new Error("WhatsApp channel account is not connected");
        if (receipt.eventType === "message.received") {
          const messageId = typeof payload.externalMessageId === "string" ? payload.externalMessageId : undefined;
          const sender = typeof payload.sender === "string" ? payload.sender : undefined;
          const timestamp = asDate(payload.timestamp);
          if (!messageId || !sender || !timestamp) throw new Error("Inbound WhatsApp receipt is incomplete");
          const conversation = await tx.conversation.upsert({
            where: { channelAccountId_externalThreadId: { channelAccountId: account.id, externalThreadId: sender } },
            create: {
              channelAccountId: account.id,
              externalThreadId: sender,
              participantSummary: [{ externalId: sender, displayName: payload.senderName }] as Prisma.InputJsonValue,
              lastMessageAt: timestamp,
            },
            update: { lastMessageAt: timestamp },
            select: { id: true },
          });
          const existing = await tx.message.findUnique({
            where: { conversationId_externalMessageId: { conversationId: conversation.id, externalMessageId: messageId } },
            select: { id: true },
          });
          if (!existing) {
            const savedMessage = await tx.message.create({
              data: {
                conversationId: conversation.id,
                externalMessageId: messageId,
                direction: "INBOUND",
                senderExternalId: sender,
                senderDisplayName: typeof payload.senderName === "string" ? payload.senderName : undefined,
                textBody: typeof payload.text === "string" ? payload.text : undefined,
                receivedAt: timestamp,
                metadata: { messageType: typeof payload.type === "string" ? payload.type : "unknown" },
              },
              select: { id: true },
            });
            if (downloaded && typeof payload.attachment === "object" && payload.attachment !== null) {
              const descriptor = payload.attachment as Record<string, unknown>;
              await tx.messageAttachment.create({
                data: {
                  messageId: savedMessage.id,
                  fileName: downloaded.fileName,
                  mimeType: downloaded.mimeType,
                  byteSize: BigInt(downloaded.byteSize),
                  providerFileId: typeof descriptor.mediaId === "string" ? descriptor.mediaId : null,
                  storageKey: downloaded.storageKey,
                },
              });
              attachmentPersisted = true;
            }
            await tx.conversation.update({ where: { id: conversation.id }, data: { unreadCount: { increment: 1 } } });
          }
        } else if (receipt.eventType === "message.status") {
          const messageId = typeof payload.externalMessageId === "string" ? payload.externalMessageId : undefined;
          const recipient = typeof payload.recipient === "string" ? payload.recipient : undefined;
          const status = typeof payload.status === "string" ? payload.status : undefined;
          const timestamp = asDate(payload.timestamp);
          if (!messageId || !recipient || !status || !timestamp) throw new Error("WhatsApp status receipt is incomplete");
          const conversation = await tx.conversation.findUnique({
            where: { channelAccountId_externalThreadId: { channelAccountId: account.id, externalThreadId: recipient } },
            select: { id: true },
          });
          if (conversation) {
            const existingMessage = await tx.message.findFirst({
              where: { conversationId: conversation.id, externalMessageId: messageId },
              select: { metadata: true, statusUpdatedAt: true, providerStatus: true },
            });
            const existingMetadata = asRecord(existingMessage?.metadata) ?? {};
            const metadataStatusTime = typeof existingMetadata.statusUpdatedAt === "string"
              ? Date.parse(existingMetadata.statusUpdatedAt)
              : Number.NaN;
            const previousStatusTime = existingMessage?.statusUpdatedAt?.getTime() ?? metadataStatusTime;
            const previousStatus = existingMessage?.providerStatus ?? existingMetadata.providerStatus;
            const incomingTime = timestamp.getTime();
            const isNewer = !Number.isFinite(previousStatusTime) || previousStatusTime < incomingTime;
            const advancesEqualTimestamp = previousStatusTime === incomingTime
              && canApplyWhatsAppStatusAtSameTimestamp(previousStatus, status);
            if (isNewer || advancesEqualTimestamp) {
              await tx.message.updateMany({
                where: {
                  conversationId: conversation.id,
                  externalMessageId: messageId,
                  ...whatsappMessageStatusTimestampWhere(timestamp, status),
                },
                data: {
                  providerStatus: status,
                  statusUpdatedAt: timestamp,
                  metadata: {
                    ...existingMetadata,
                    providerStatus: status,
                    statusErrorCode: typeof payload.errorCode === "string" ? payload.errorCode : undefined,
                    statusErrorTitle: typeof payload.errorTitle === "string" ? payload.errorTitle : undefined,
                    statusUpdatedAt: timestamp.toISOString(),
                  } as Prisma.InputJsonValue,
                },
              });
            }
          }
          await tx.outboundDelivery.updateMany({
            where: {
              channelAccountId: account.id,
              externalMessageId: messageId,
              ...whatsappDeliveryStatusTimestampWhere(timestamp, status),
            },
            data: {
              status,
              errorCode: typeof payload.errorCode === "string" ? payload.errorCode : null,
              statusUpdatedAt: timestamp,
            },
          });
        } else {
          throw new Error("Unsupported WhatsApp webhook event type");
        }
        await tx.providerEvent.update({
          where: { id: receipt.id },
          data: { processedAt: new Date(), processingError: null },
        });
      });
      if (downloaded && !attachmentPersisted) {
        await removeWhatsAppAttachment(downloaded.storageKey).catch(() => undefined);
      }
      recovered += 1;
      } catch (error) {
        if (downloaded) await removeWhatsAppAttachment(downloaded.storageKey).catch(() => undefined);
        throw error;
      }
    } catch (error) {
      failed += 1;
      await prisma.providerEvent.updateMany({
        where: { id: receipt.id, processedAt: null },
        data: { processingError: error instanceof Error ? error.message.slice(0, 500) : "Webhook recovery failed" },
      }).catch(() => undefined);
    }
  }
  return { examined: receipts.length, recovered, failed };
}

/** Starts a non-overlapping polling loop and returns its shutdown function. */
export function startWhatsAppWebhookRecoveryWorker(
  prisma: PrismaClient,
  options: RecoveryOptions = {},
): () => Promise<void> {
  const pollIntervalMs = Math.max(options.pollIntervalMs ?? 30_000, 5_000);
  let stopped = false;
  let polling = false;
  let resolveIdle: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const poll = async () => {
    if (stopped) return;
    polling = true;
    try {
      const recover = async () => {
        const result = await recoverUnprocessedWhatsAppWebhooks(prisma, options);
        if (result.examined > 0) console.info("WhatsApp webhook recovery batch", result);
      };
      if (options.leaseClient) {
        await runWithRedisLease(options.leaseClient, "webhook-recovery:whatsapp", recover);
      } else {
        await recover();
      }
    } catch (error) {
      console.error("WhatsApp webhook recovery worker failed", error);
    } finally {
      polling = false;
      resolveIdle?.();
      resolveIdle = undefined;
      if (!stopped) {
        timer = setTimeout(() => void poll(), pollIntervalMs);
        timer.unref?.();
      }
    }
  };
  void poll();
  return async () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    if (polling) await new Promise<void>((resolve) => { resolveIdle = resolve; });
  };
}
