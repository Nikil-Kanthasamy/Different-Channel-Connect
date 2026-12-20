import { Router, type RequestHandler, type Response } from "express";
import { Prisma, PrismaClient } from "@prisma/client";
import { z } from "zod";
import type { ConnectedAccount } from "./adapter.js";
import type { ProviderId } from "./catalog.js";
import { ProviderRateLimitError } from "../email/http-response.js";
import { WhatsAppServiceWindowClosedError } from "./whatsapp-messaging-adapter.js";
import { ProviderQuotaUnavailableError } from "../security/provider-quota.js";
import { getProvider } from "./catalog.js";
import {
  whatsappDeliveryStatusTimestampWhere,
  whatsappMessageStatusTimestampWhere,
} from "./whatsapp-status-order.js";
import type { MessagingAdapterRegistry } from "./messaging-registry.js";

const SOCIAL = ["WHATSAPP", "INSTAGRAM", "LINKEDIN", "TELEGRAM"] as const;

function respondMessagingQuotaError(response: Response, error: unknown): boolean {
  if (error instanceof ProviderQuotaUnavailableError) {
    response.status(503).json({ error: "Messaging provider quota service is unavailable" });
    return true;
  }
  if (error instanceof ProviderRateLimitError) {
    if (error.retryAfterMs !== undefined) response.setHeader("Retry-After", String(Math.max(1, Math.ceil(error.retryAfterMs / 1000))));
    response.status(429).json({ error: "The messaging provider is rate limiting requests", retryAfterMs: error.retryAfterMs });
    return true;
  }
  return false;
}

export type MessagingProviderOperation = "conversations" | "messages" | "send";

export function messagingProviderErrorResponse(operation: MessagingProviderOperation): { status: number; error: string } {
  const messages: Record<MessagingProviderOperation, string> = {
    conversations: "Could not load conversations",
    messages: "Could not read messages",
    send: "Message delivery failed",
  };
  // Provider response bodies can contain recipient, account, or request details.
  return { status: 502, error: messages[operation] };
}

export function createMessagingRouter(prisma: PrismaClient, requireAuth: RequestHandler, adapters: MessagingAdapterRegistry): Router {
  const router = Router();
  const base = "/agents/:agentId/channels/:accountId";

  async function loadAccount(request: Parameters<RequestHandler>[0], response: Parameters<RequestHandler>[1]) {
    if (!request.auth) {
      response.status(401).json({ error: "Authentication required" });
      return undefined;
    }
    const account = await prisma.channelAccount.findFirst({
      where: {
        id: String(request.params.accountId),
        agentId: String(request.params.agentId),
        tenantId: request.auth.tenantId,
        status: "CONNECTED",
        provider: { in: [...SOCIAL] },
      },
    });
    if (!account) {
      response.status(404).json({ error: "Connected messaging account not found" });
      return undefined;
    }
    const providerId = account.provider.toLowerCase() as ProviderId;
    const definition = getProvider(providerId);
    if (!definition) {
      response.status(400).json({ error: "Unsupported messaging provider" });
      return undefined;
    }
    const connected: ConnectedAccount = {
      provider: providerId,
      externalAccountId: account.externalAccountId,
      displayName: account.displayName ?? undefined,
      address: account.emailAddress ?? undefined,
      capabilities: definition.capabilities,
      metadata: {
        ...(typeof account.metadata === "object" && account.metadata !== null && !Array.isArray(account.metadata)
          ? account.metadata as Record<string, unknown> : {}),
        channelAccountId: account.id,
        tenantId: account.tenantId,
      },
    };
    const adapter = adapters.get(providerId, connected, definition.capabilities);
    if (!adapter) {
      response.status(501).json({ error: "Messaging provider adapter is not available" });
      return undefined;
    }
    return { account, connected, adapter };
  }

  router.get(base + "/conversations", requireAuth, async (request, response) => {
    const context = await loadAccount(request, response);
    if (!context) return;
    const limit = Math.min(Math.max(Number(request.query.limit) || 30, 1), 100);
    try {
      const result = await context.adapter.listConversations({
        account: context.connected,
        cursor: typeof request.query.cursor === "string" ? request.query.cursor : undefined,
        limit,
      });
      response.json(result);
    } catch (error) {
      if (respondMessagingQuotaError(response, error)) return;
      const safeError = messagingProviderErrorResponse("conversations");
      response.status(safeError.status).json({ error: safeError.error });
    }
  });

  router.get(base + "/conversations/:conversationId/messages", requireAuth, async (request, response) => {
    const context = await loadAccount(request, response);
    if (!context) return;
    const limit = Math.min(Math.max(Number(request.query.limit) || 50, 1), 100);
    try {
      const result = await context.adapter.listMessages({
        account: context.connected,
        externalThreadId: String(request.params.conversationId),
        cursor: typeof request.query.cursor === "string" ? request.query.cursor : undefined,
        limit,
      });
      response.json(result);
    } catch (error) {
      if (respondMessagingQuotaError(response, error)) return;
      const safeError = messagingProviderErrorResponse("messages");
      response.status(safeError.status).json({ error: safeError.error });
    }
  });

  router.post(base + "/conversations/:conversationId/messages", requireAuth, async (request, response) => {
    const context = await loadAccount(request, response);
    if (!context) return;
    const parsed = z.object({
      text: z.string().max(20_000).optional(),
      media: z.object({
        type: z.enum(["image", "video", "audio", "document"]),
        url: z.string().url().max(4096).refine((value) => {
          try { const parsed = new URL(value); return parsed.protocol === "https:" && !parsed.username && !parsed.password && (!parsed.port || parsed.port === "443"); } catch { return false; }
        }, "Media URL must use HTTPS").optional(),
        mediaId: z.string().regex(/^[A-Za-z0-9_-]{1,256}$/).optional(),
        fileName: z.string().max(240).optional(),
        mimeType: z.string().max(160).optional(),
        caption: z.string().max(1024).optional(),
      }).refine((media) => Boolean(media.url) !== Boolean(media.mediaId), "Provide exactly one media URL or uploaded media ID").optional(),
      idempotencyKey: z.string().min(8).max(128),
    }).refine((value) => Boolean(value.text?.trim() || value.media), {
      message: "Provide text or a media attachment",
    }).safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: "Invalid message", details: parsed.error.flatten() });
      return;
    }
    if (context.account.provider === "INSTAGRAM" && (parsed.data.text?.length ?? 0) > 1000) {
      response.status(400).json({ error: "Instagram message text cannot exceed 1000 characters" });
      return;
    }
    if (parsed.data.media && context.account.provider !== "WHATSAPP") {
      response.status(400).json({ error: "Media URL sending is currently supported for WhatsApp only" });
      return;
    }
    if (parsed.data.media && parsed.data.text?.trim()) {
      response.status(400).json({ error: "Provide either text or media caption, not both" });
      return;
    }
    const key = parsed.data.idempotencyKey;
    const where = {
      channelAccountId_idempotencyKey: {
        channelAccountId: context.account.id,
        idempotencyKey: key,
      },
    };
    try {
      const prior = await prisma.outboundDelivery.findUnique({ where });
      if (prior?.externalMessageId) {
        if (prior.status === "SENT" || ["sent", "SENT", "delivered", "DELIVERED", "read", "READ"].includes(prior.status)) {
          response.json({ sent: true, duplicate: true, externalMessageId: prior.externalMessageId });
        } else {
          response.status(409).json({ error: "The provider already accepted this idempotency key; use a new key for a new send attempt" });
        }
        return;
      }
      if (prior?.retryAfterAt && prior.retryAfterAt.getTime() > Date.now()) {
        const retryAfterSeconds = Math.max(1, Math.ceil((prior.retryAfterAt.getTime() - Date.now()) / 1000));
        response.setHeader("Retry-After", String(retryAfterSeconds));
        response.status(429).json({ error: "The provider requested a delay before retrying this message" });
        return;
      }
      if (prior?.status === "PROCESSING") {
        response.status(409).json({ error: "This send request is already being processed" });
        return;
      }
      if (prior) {
        const changed = await prisma.outboundDelivery.updateMany({
          where: {
            id: prior.id,
            status: "FAILED",
            OR: [{ retryAfterAt: null }, { retryAfterAt: { lte: new Date() } }],
          },
          data: { status: "PROCESSING", errorCode: null, retryAfterAt: null },
        });
        if (changed.count !== 1) {
          response.status(409).json({ error: "This send request is already being processed" });
          return;
        }
      } else {
        await prisma.outboundDelivery.create({
          data: {
            tenantId: context.account.tenantId,
            agentId: context.account.agentId,
            channelAccountId: context.account.id,
            idempotencyKey: key,
            status: "PROCESSING",
          },
        });
      }
    } catch (error) {
      if (typeof error === "object" && error !== null && "code" in error && error.code === "P2002") {
        response.status(409).json({ error: "This send request is already being processed" });
        return;
      }
      response.status(503).json({ error: "Could not reserve outbound delivery" });
      return;
    }

    let providerAccepted = false;
    let acceptedExternalMessageId: string | undefined;
    try {
      const sent = await context.adapter.sendMessage({
        account: context.connected,
        externalThreadId: String(request.params.conversationId),
        recipient: "",
        text: parsed.data.text ?? parsed.data.media?.caption ?? "",
        media: parsed.data.media,
        idempotencyKey: key,
      });
      providerAccepted = true;
      acceptedExternalMessageId = sent.externalMessageId;
      // Publish the provider ID before persisting the local message so a fast
      // status webhook can safely update this delivery without being overwritten.
      await prisma.outboundDelivery.updateMany({
        where: {
          channelAccountId: context.account.id,
          idempotencyKey: key,
          status: "PROCESSING",
        },
        data: { externalMessageId: sent.externalMessageId },
      });
      const conversation = await prisma.conversation.upsert({
        where: {
          channelAccountId_externalThreadId: {
            channelAccountId: context.account.id,
            externalThreadId: String(request.params.conversationId),
          },
        },
        create: {
          channelAccountId: context.account.id,
          externalThreadId: String(request.params.conversationId),
          lastMessageAt: sent.acceptedAt,
        },
        update: { lastMessageAt: sent.acceptedAt },
        select: { id: true },
      });
      const savedMessage = await prisma.message.upsert({
        where: {
          conversationId_externalMessageId: {
            conversationId: conversation.id,
            externalMessageId: sent.externalMessageId,
          },
        },
        create: {
          conversationId: conversation.id,
          externalMessageId: sent.externalMessageId,
          direction: "OUTBOUND",
          textBody: parsed.data.text ?? parsed.data.media?.caption ?? null,
          metadata: parsed.data.media ? {
            media: {
              type: parsed.data.media.type,
              ...(parsed.data.media.url ? { url: parsed.data.media.url } : {}),
              ...(parsed.data.media.mediaId ? { mediaId: parsed.data.media.mediaId } : {}),
              ...(parsed.data.media.fileName ? { fileName: parsed.data.media.fileName } : {}),
              ...(parsed.data.media.mimeType ? { mimeType: parsed.data.media.mimeType } : {}),
            },
          } : undefined,
          sentAt: sent.acceptedAt,
        },
        update: {
          textBody: parsed.data.text ?? parsed.data.media?.caption ?? null,
          metadata: parsed.data.media ? {
            media: {
              type: parsed.data.media.type,
              url: parsed.data.media.url,
              mediaId: parsed.data.media.mediaId,
              fileName: parsed.data.media.fileName,
              mimeType: parsed.data.media.mimeType,
            },
          } : undefined,
          sentAt: sent.acceptedAt,
        },
      });
      if (context.account.provider === "WHATSAPP") {
        const earlyStatuses = await prisma.providerEvent.findMany({
          where: {
            provider: "WHATSAPP",
            channelAccountId: context.account.id,
            eventType: "message.status",
            externalEventId: { startsWith: sent.externalMessageId + ":" },
          },
          select: { payload: true, receivedAt: true },
          take: 20,
        });
        const orderedEarlyStatuses = earlyStatuses
          .map((event) => ({
            ...(event.payload as { status?: string; timestamp?: Date | string; errorCode?: string; errorTitle?: string }),
            receivedAt: event.receivedAt,
          }))
          .map((event) => ({
            ...event,
            timestamp: event.timestamp ? new Date(String(event.timestamp)) : undefined,
          }))
          .filter((event) => typeof event.status === "string" && event.timestamp && !Number.isNaN(event.timestamp.getTime()))
          .sort((a, b) => a.timestamp!.getTime() - b.timestamp!.getTime()
            || a.receivedAt.getTime() - b.receivedAt.getTime());
        let reconciledMetadata = typeof savedMessage.metadata === "object" && savedMessage.metadata !== null && !Array.isArray(savedMessage.metadata)
          ? savedMessage.metadata as Record<string, unknown>
          : {};
        for (const earlyStatus of orderedEarlyStatuses) {
          if (!earlyStatus.status || !earlyStatus.timestamp) continue;
          const nextMetadata: Record<string, unknown> = {
            ...reconciledMetadata,
            providerStatus: earlyStatus.status,
            statusUpdatedAt: earlyStatus.timestamp.toISOString(),
          };
          if (typeof earlyStatus.errorCode === "string") nextMetadata.statusErrorCode = earlyStatus.errorCode;
          else delete nextMetadata.statusErrorCode;
          if (typeof earlyStatus.errorTitle === "string") nextMetadata.statusErrorTitle = earlyStatus.errorTitle;
          else delete nextMetadata.statusErrorTitle;
          const messageUpdate = await prisma.message.updateMany({
            where: {
              id: savedMessage.id,
              ...whatsappMessageStatusTimestampWhere(earlyStatus.timestamp, earlyStatus.status),
            },
            data: {
              providerStatus: earlyStatus.status,
              statusUpdatedAt: earlyStatus.timestamp,
              metadata: nextMetadata as Prisma.InputJsonValue,
            },
          });
          if (messageUpdate.count > 0) reconciledMetadata = nextMetadata;
          await prisma.outboundDelivery.updateMany({
            where: {
              channelAccountId: context.account.id,
              idempotencyKey: key,
              externalMessageId: sent.externalMessageId,
              ...whatsappDeliveryStatusTimestampWhere(earlyStatus.timestamp, earlyStatus.status),
            },
            data: {
              status: earlyStatus.status,
              statusUpdatedAt: earlyStatus.timestamp,
              externalMessageId: sent.externalMessageId,
            },
          });
        }
      }
      // A fast provider webhook may already have advanced this delivery to
      // delivered/read/failed. Only promote PROCESSING to SENT; never downgrade it.
      await prisma.outboundDelivery.updateMany({
        where: {
          channelAccountId: context.account.id,
          idempotencyKey: key,
          status: "PROCESSING",
        },
        data: { status: "SENT", externalMessageId: sent.externalMessageId },
      });
      response.status(202).json({ sent: true, ...sent });
    } catch (error) {
      if (!providerAccepted && error instanceof ProviderQuotaUnavailableError) {
        await prisma.outboundDelivery.updateMany({
          where: { channelAccountId: context.account.id, idempotencyKey: key, status: "PROCESSING" },
          data: { status: "FAILED", errorCode: "QUOTA_SERVICE_UNAVAILABLE", retryAfterAt: null },
        }).catch(() => undefined);
        response.status(503).json({ error: "Messaging provider quota service is unavailable" });
        return;
      }
      if (!providerAccepted && error instanceof WhatsAppServiceWindowClosedError) {
        await prisma.outboundDelivery.updateMany({
          where: { channelAccountId: context.account.id, idempotencyKey: key, status: "PROCESSING" },
          data: { status: "FAILED", errorCode: "WHATSAPP_SERVICE_WINDOW_CLOSED", retryAfterAt: null },
        }).catch(() => undefined);
        response.status(422).json({
          error: "This free-form WhatsApp message is outside the customer-service window. Approved template sending is not available yet.",
        });
        return;
      }
      if (!providerAccepted && error instanceof ProviderRateLimitError) {
        const retryAfterAt = error.retryAfterMs === undefined
          ? null
          : new Date(Date.now() + error.retryAfterMs);
        await prisma.outboundDelivery.updateMany({
          where: {
            channelAccountId: context.account.id,
            idempotencyKey: key,
            status: "PROCESSING",
          },
          data: {
            status: "FAILED",
            errorCode: "PROVIDER_RATE_LIMITED",
            retryAfterAt,
          },
        }).catch(() => undefined);
        if (error.retryAfterMs !== undefined) {
          response.setHeader("Retry-After", String(Math.max(0, Math.ceil(error.retryAfterMs / 1000))));
        }
        response.status(429).json({ error: "The messaging provider is rate limiting requests" });
        return;
      }
      if (providerAccepted) {
        // The provider has accepted this message. Keep the reservation non-retryable
        // even if local persistence fails; retrying could send a second copy.
        await prisma.outboundDelivery.updateMany({
          where: {
            channelAccountId: context.account.id,
            idempotencyKey: key,
            status: "PROCESSING",
          },
          data: {
            ...(acceptedExternalMessageId ? { externalMessageId: acceptedExternalMessageId } : {}),
            errorCode: "LOCAL_PERSISTENCE_PENDING",
          },
        }).catch(() => undefined);
      } else {
        // A transport error, timeout, or malformed response does not prove that
        // the provider rejected the request. Keep the idempotency reservation
        // blocked until an operator/provider reconciliation establishes outcome.
        await prisma.outboundDelivery.updateMany({
          where: {
            channelAccountId: context.account.id,
            idempotencyKey: key,
            status: "PROCESSING",
          },
          data: { errorCode: "PROVIDER_OUTCOME_UNKNOWN" },
        }).catch(() => undefined);
      }
      const safeError = messagingProviderErrorResponse("send");
      response.status(safeError.status).json({ error: safeError.error });
    }
  });

  return router;
}
