import express, { Router } from "express";
import { Prisma, PrismaClient, Provider } from "@prisma/client";
import { decryptWebhookCredential } from "./webhook-credentials.js";
import {
  canApplyWhatsAppStatusAtSameTimestamp,
  whatsappDeliveryStatusTimestampWhere,
  whatsappMessageStatusTimestampWhere,
} from "./whatsapp-status-order.js";
import { downloadWhatsAppAttachment, removeWhatsAppAttachment } from "./whatsapp-media.js";
import {
  normalizeWhatsAppWebhook,
  normalizeWhatsAppStatuses,
  verifyMetaWebhookChallenge,
  verifyMetaWebhookSignature,
} from "./whatsapp-cloud.js";

export function createWhatsAppWebhookRouter(prisma: PrismaClient): Router {
  const router = Router();

  router.get("/webhooks/whatsapp", (request, response) => {
    const challenge = verifyMetaWebhookChallenge(
      typeof request.query["hub.mode"] === "string" ? request.query["hub.mode"] : undefined,
      typeof request.query["hub.verify_token"] === "string" ? request.query["hub.verify_token"] : undefined,
      typeof request.query["hub.challenge"] === "string" ? request.query["hub.challenge"] : undefined,
      process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN || "",
    );
    if (!challenge) {
      response.status(403).send("Webhook verification failed");
      return;
    }
    response.status(200).type("text/plain").send(challenge);
  });

  router.post("/webhooks/whatsapp", express.raw({ type: "application/json", limit: "2mb" }), async (request, response) => {
    const rawBody = Buffer.isBuffer(request.body) ? request.body : Buffer.from([]);
    if (!verifyMetaWebhookSignature(rawBody, request.header("x-hub-signature-256"), process.env.META_APP_SECRET || "")) {
      response.status(401).json({ error: "Invalid Meta webhook signature" });
      return;
    }

    let payload: unknown;
    try {
      payload = JSON.parse(rawBody.toString("utf8"));
    } catch {
      response.status(400).json({ error: "Invalid webhook JSON" });
      return;
    }
    const messages = normalizeWhatsAppWebhook(payload);
    const statuses = normalizeWhatsAppStatuses(payload);
    let processed = 0;
    let duplicates = 0;

    for (const status of statuses) {
      const account = await prisma.channelAccount.findFirst({
        where: { provider: Provider.WHATSAPP, externalAccountId: status.phoneNumberId, status: "CONNECTED" },
        select: { id: true },
      });
      if (!account) {
        response.status(503).json({ error: "WhatsApp phone number is not connected yet" });
        return;
      }
      const eventId = [status.externalMessageId, status.status, status.timestamp.getTime()].join(":");
      try {
        await prisma.providerEvent.create({ data: {
          provider: Provider.WHATSAPP, externalEventId: eventId, channelAccountId: account.id,
          eventType: "message.status", payload: status as unknown as Prisma.InputJsonValue,
        } });
        await prisma.$transaction(async (tx) => {
          const conversation = await tx.conversation.findUnique({
            where: { channelAccountId_externalThreadId: { channelAccountId: account.id, externalThreadId: status.recipient } },
            select: { id: true },
          });
          if (conversation) {
            const existingMessage = await tx.message.findFirst({
              where: { conversationId: conversation.id, externalMessageId: status.externalMessageId },
              select: { metadata: true, statusUpdatedAt: true, providerStatus: true },
            });
            const existingMetadata = existingMessage?.metadata && typeof existingMessage.metadata === "object" && !Array.isArray(existingMessage.metadata)
              ? existingMessage.metadata as Record<string, unknown>
              : {};
            const metadataStatusTime = typeof existingMetadata.statusUpdatedAt === "string"
              ? Date.parse(existingMetadata.statusUpdatedAt)
              : Number.NaN;
            const previousStatusTime = existingMessage?.statusUpdatedAt?.getTime() ?? metadataStatusTime;
            const previousStatus = existingMessage?.providerStatus ?? existingMetadata.providerStatus;
            const incomingTime = status.timestamp.getTime();
            const isNewer = !Number.isFinite(previousStatusTime) || previousStatusTime < incomingTime;
            const advancesEqualTimestamp = previousStatusTime === incomingTime
              && canApplyWhatsAppStatusAtSameTimestamp(previousStatus, status.status);
            if (isNewer || advancesEqualTimestamp) {
              await tx.message.updateMany({
                where: {
                  conversationId: conversation.id,
                  externalMessageId: status.externalMessageId,
                  ...whatsappMessageStatusTimestampWhere(status.timestamp, status.status),
                },
                data: {
                  providerStatus: status.status,
                  statusUpdatedAt: status.timestamp,
                  metadata: { ...existingMetadata, providerStatus: status.status, statusErrorCode: status.errorCode, statusErrorTitle: status.errorTitle, statusUpdatedAt: status.timestamp.toISOString() } as Prisma.InputJsonValue,
                },
              });
            }
          }
          await tx.outboundDelivery.updateMany({
            where: {
              channelAccountId: account.id,
              externalMessageId: status.externalMessageId,
              ...whatsappDeliveryStatusTimestampWhere(status.timestamp, status.status),
            },
            data: { status: status.status, errorCode: status.errorCode, statusUpdatedAt: status.timestamp },
          });
          await tx.providerEvent.update({
            where: { provider_externalEventId: { provider: Provider.WHATSAPP, externalEventId: eventId } },
            data: { processedAt: new Date(), processingError: null },
          });
        });
        processed += 1;
      } catch (error) {
        if (typeof error === "object" && error !== null && "code" in error && error.code === "P2002") {
          duplicates += 1;
          continue;
        }
        throw error;
      }
    }
    for (const message of messages) {
      const account = await prisma.channelAccount.findFirst({
        where: {
          provider: Provider.WHATSAPP,
          externalAccountId: message.phoneNumberId,
          status: "CONNECTED",
        },
        select: { id: true, credential: { select: { accessTokenCipher: true } } },
      });
      if (!account) {
        // Return a retryable failure so Meta can redeliver after the account is connected.
        response.status(503).json({ error: "WhatsApp phone number is not connected yet" });
        return;
      }
      let downloaded: Awaited<ReturnType<typeof downloadWhatsAppAttachment>> | undefined;
      try {
        await prisma.providerEvent.create({
          data: {
            provider: Provider.WHATSAPP,
            externalEventId: message.externalMessageId,
            channelAccountId: account.id,
            eventType: "message.received",
            payload: message as unknown as Prisma.InputJsonValue,
          },
        });
        if (message.attachment) {
          const cipher = account.credential?.accessTokenCipher;
          if (!cipher) throw new Error("WhatsApp access token is unavailable for media download");
          const accessToken = decryptWebhookCredential(cipher);
          downloaded = await downloadWhatsAppAttachment(accessToken, message.attachment);
        }
        await prisma.$transaction(async (tx) => {
          const conversation = await tx.conversation.upsert({
            where: {
              channelAccountId_externalThreadId: {
                channelAccountId: account.id,
                externalThreadId: message.sender,
              },
            },
            create: {
              channelAccountId: account.id,
              externalThreadId: message.sender,
              participantSummary: [{ externalId: message.sender, displayName: message.senderName }] as Prisma.InputJsonValue,
              lastMessageAt: message.timestamp,
              unreadCount: 1,
            },
            update: {
              lastMessageAt: message.timestamp,
              unreadCount: { increment: 1 },
              participantSummary: [{ externalId: message.sender, displayName: message.senderName }] as Prisma.InputJsonValue,
            },
            select: { id: true },
          });
          const savedMessage = await tx.message.create({
            data: {
              conversationId: conversation.id,
              externalMessageId: message.externalMessageId,
              direction: "INBOUND",
              senderExternalId: message.sender,
              senderDisplayName: message.senderName,
              textBody: message.text,
              receivedAt: message.timestamp,
              metadata: { messageType: message.type } as Prisma.InputJsonValue,
            },
            select: { id: true },
          });
          if (message.attachment && downloaded) {
            await tx.messageAttachment.create({
              data: {
                messageId: savedMessage.id,
                fileName: downloaded.fileName,
                mimeType: downloaded.mimeType,
                byteSize: BigInt(downloaded.byteSize),
                providerFileId: message.attachment.mediaId,
                storageKey: downloaded.storageKey,
              },
            });
          }
          await tx.providerEvent.update({
            where: {
              provider_externalEventId: {
                provider: Provider.WHATSAPP,
                externalEventId: message.externalMessageId,
              },
            },
            data: { processedAt: new Date(), processingError: null },
          });
        });
        processed += 1;
      } catch (error) {
        if (downloaded) await removeWhatsAppAttachment(downloaded.storageKey).catch(() => undefined);
        if (typeof error === "object" && error !== null && "code" in error && error.code === "P2002") {
          duplicates += 1;
          continue;
        }
        await prisma.providerEvent.updateMany({
          where: { provider: Provider.WHATSAPP, externalEventId: message.externalMessageId, processedAt: null },
          data: { processingError: error instanceof Error ? error.message.slice(0, 500) : "WhatsApp message processing failed" },
        }).catch(() => undefined);
        response.status(503).json({ error: "WhatsApp message processing failed; retry later" });
        return;
      }
    }
    response.status(200).json({ received: true, processed, duplicates });
  });

  return router;
}
