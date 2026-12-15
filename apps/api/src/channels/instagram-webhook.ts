import express, { Router } from "express";
import { Prisma, PrismaClient, Provider } from "@prisma/client";
import { normalizeInstagramReactionWebhook, normalizeInstagramWebhook, verifyInstagramWebhookSignature } from "./instagram-cloud.js";
import { verifyMetaWebhookChallenge } from "./whatsapp-cloud.js";
import { downloadInstagramAttachment, removeInstagramAttachment } from "./instagram-media.js";

export function createInstagramWebhookRouter(prisma: PrismaClient): Router {
  const router = Router();
  router.get("/webhooks/instagram", (request, response) => {
    const challenge = verifyMetaWebhookChallenge(
      typeof request.query["hub.mode"] === "string" ? request.query["hub.mode"] : undefined,
      typeof request.query["hub.verify_token"] === "string" ? request.query["hub.verify_token"] : undefined,
      typeof request.query["hub.challenge"] === "string" ? request.query["hub.challenge"] : undefined,
      process.env.INSTAGRAM_WEBHOOK_VERIFY_TOKEN || "",
    );
    if (!challenge) {
      response.status(403).send("Webhook verification failed");
      return;
    }
    response.status(200).type("text/plain").send(challenge);
  });

  router.post("/webhooks/instagram", express.raw({ type: "application/json", limit: "2mb" }), async (request, response) => {
    const rawBody = Buffer.isBuffer(request.body) ? request.body : Buffer.from([]);
    if (!verifyInstagramWebhookSignature(rawBody, request.header("x-hub-signature-256"), process.env.META_APP_SECRET || "")) {
      response.status(401).json({ error: "Invalid Meta webhook signature" });
      return;
    }
    let payload: unknown;
    try { payload = JSON.parse(rawBody.toString("utf8")); }
    catch { response.status(400).json({ error: "Invalid webhook JSON" }); return; }
    const messages = normalizeInstagramWebhook(payload);
    const reactions = normalizeInstagramReactionWebhook(payload);
    let processed = 0;
    let reactionsProcessed = 0;
    let duplicates = 0;

    for (const message of messages) {
      const account = await prisma.channelAccount.findFirst({
        where: { provider: Provider.INSTAGRAM, externalAccountId: message.instagramUserId, status: "CONNECTED" },
        select: { id: true },
      });
      if (!account) {
        response.status(503).json({ error: "Instagram account is not connected yet" });
        return;
      }
      const existingReceipt = await prisma.providerEvent.findUnique({
        where: { provider_externalEventId: { provider: Provider.INSTAGRAM, externalEventId: message.externalMessageId } },
        select: { id: true },
      });
      if (existingReceipt) { duplicates += 1; continue; }
      const storedMedia: Array<{ media: Awaited<ReturnType<typeof downloadInstagramAttachment>>; providerFileId?: string }> = [];
      try {
        for (const attachment of message.attachments) {
          if (attachment.url && ["image", "video", "audio", "file", "ig_reel", "reel"].includes(attachment.type)) {
            storedMedia.push({ media: await downloadInstagramAttachment({ url: attachment.url, type: attachment.type, title: attachment.title }), providerFileId: attachment.mediaId });
          }
        }
        // Receipt, conversation, and message commit together. Meta retries therefore
        // cannot increment unread counts twice or leave a receipt without its message.
        const inserted = await prisma.$transaction(async (tx) => {
          const receipt = await tx.providerEvent.createMany({
            data: [{
              provider: Provider.INSTAGRAM,
              externalEventId: message.externalMessageId,
              channelAccountId: account.id,
              eventType: "message.received",
              payload: {
                instagramUserId: message.instagramUserId, senderId: message.senderId,
                externalMessageId: message.externalMessageId, timestamp: message.timestamp.toISOString(),
                text: message.text, attachments: message.attachments.map(({ type, mediaId, title }) => ({ type, ...(mediaId ? { mediaId } : {}), ...(title ? { title } : {}) })),
                unsupported: message.unsupported,
                ...(message.adminText ? { adminText: message.adminText } : {}),
                ...(message.handoffReason ? { handoffReason: message.handoffReason } : {}),
              } as unknown as Prisma.InputJsonValue,
            }],
            skipDuplicates: true,
          });
          if (receipt.count === 0) return false;

          const conversation = await tx.conversation.upsert({
            where: { channelAccountId_externalThreadId: { channelAccountId: account.id, externalThreadId: message.senderId } },
            create: {
              channelAccountId: account.id,
              externalThreadId: message.senderId,
              participantSummary: [{ externalId: message.senderId }] as Prisma.InputJsonValue,
              lastMessageAt: message.timestamp,
              unreadCount: 1,
            },
            update: { lastMessageAt: message.timestamp, unreadCount: { increment: 1 } },
            select: { id: true },
          });
          await tx.message.create({
            data: {
              conversationId: conversation.id,
              externalMessageId: message.externalMessageId,
              direction: "INBOUND",
              senderExternalId: message.senderId,
              textBody: message.text,
              receivedAt: message.timestamp,
              attachments: { create: storedMedia.map(({ media, providerFileId }) => ({
                fileName: media.fileName, mimeType: media.mimeType, byteSize: BigInt(media.byteSize),
                providerFileId, storageKey: media.storageKey,
              })) },
              metadata: {
                provider: "instagram",
                attachments: message.attachments.map(({ type, mediaId, title }) => ({ type, ...(mediaId ? { mediaId } : {}), ...(title ? { title } : {}) })),
                unsupported: message.unsupported,
                ...(message.adminText ? { adminText: message.adminText } : {}),
                ...(message.handoffReason ? { handoffReason: message.handoffReason } : {}),
              } as unknown as Prisma.InputJsonValue,
            },
          });
          await tx.providerEvent.update({
            where: { provider_externalEventId: { provider: Provider.INSTAGRAM, externalEventId: message.externalMessageId } },
            data: { processedAt: new Date(), processingError: null },
          });
          return true;
        });
        if (inserted) processed += 1;
        else {
          duplicates += 1;
          await Promise.all(storedMedia.map(({ media }) => removeInstagramAttachment(media.storageKey)));
        }
      } catch (error) {
        await Promise.all(storedMedia.map(({ media }) => removeInstagramAttachment(media.storageKey).catch(() => undefined)));
        await prisma.providerEvent.updateMany({
          where: { provider: Provider.INSTAGRAM, externalEventId: message.externalMessageId, processedAt: null },
          data: { processingError: error instanceof Error ? error.message.slice(0, 500) : "Instagram message processing failed" },
        }).catch(() => undefined);
        response.status(503).json({ error: "Instagram message processing failed; retry later" });
        return;
      }
    }

    for (const reaction of reactions) {
      const account = await prisma.channelAccount.findFirst({
        where: { provider: Provider.INSTAGRAM, externalAccountId: reaction.instagramUserId, status: "CONNECTED" },
        select: { id: true },
      });
      if (!account) {
        response.status(503).json({ error: "Instagram account is not connected yet" });
        return;
      }
      const externalEventId = [
        "reaction", reaction.targetMessageId, reaction.senderId, reaction.action, String(reaction.timestamp.getTime()),
      ].join(":");
      try {
        const inserted = await prisma.$transaction(async (tx) => {
          const receipt = await tx.providerEvent.createMany({
            data: [{
              provider: Provider.INSTAGRAM,
              externalEventId,
              channelAccountId: account.id,
              eventType: reaction.action === "react" ? "message.reaction_added" : "message.reaction_removed",
              payload: {
                instagramUserId: reaction.instagramUserId,
                senderId: reaction.senderId,
                targetMessageId: reaction.targetMessageId,
                action: reaction.action,
                ...(reaction.reaction ? { reaction: reaction.reaction } : {}),
                ...(reaction.emoji ? { emoji: reaction.emoji } : {}),
                timestamp: reaction.timestamp.toISOString(),
              } as Prisma.InputJsonValue,
            }],
            skipDuplicates: true,
          });
          if (receipt.count === 0) return false;
          const target = await tx.message.findFirst({
            where: {
              externalMessageId: reaction.targetMessageId,
              direction: "OUTBOUND",
              conversation: { channelAccountId: account.id },
            },
            select: { id: true, metadata: true },
          });
          if (target) {
            const metadata = target.metadata && typeof target.metadata === "object" && !Array.isArray(target.metadata)
              ? target.metadata as Record<string, unknown> : {};
            const prior = Array.isArray(metadata.instagramReactions) ? metadata.instagramReactions as Array<Record<string, unknown>> : [];
            const withoutSender = prior.filter((item) => item.senderId !== reaction.senderId);
            const next = reaction.action === "react"
              ? [...withoutSender, {
                  senderId: reaction.senderId,
                  ...(reaction.reaction ? { reaction: reaction.reaction } : {}),
                  ...(reaction.emoji ? { emoji: reaction.emoji } : {}),
                  timestamp: reaction.timestamp.toISOString(),
                }]
              : withoutSender;
            await tx.message.update({
              where: { id: target.id },
              data: { metadata: { ...metadata, instagramReactions: next } as Prisma.InputJsonValue },
            });
          }
          await tx.providerEvent.update({
            where: { provider_externalEventId: { provider: Provider.INSTAGRAM, externalEventId } },
            data: { processedAt: new Date(), processingError: null },
          });
          return true;
        }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
        if (inserted) reactionsProcessed += 1;
        else duplicates += 1;
      } catch (error) {
        await prisma.providerEvent.updateMany({
          where: { provider: Provider.INSTAGRAM, externalEventId, processedAt: null },
          data: { processingError: error instanceof Error ? error.message.slice(0, 500) : "Instagram reaction processing failed" },
        }).catch(() => undefined);
        response.status(503).json({ error: "Instagram reaction processing failed; retry later" });
        return;
      }
    }
    response.status(200).json({ received: true, processed, reactionsProcessed, duplicates });
  });
  return router;
}
