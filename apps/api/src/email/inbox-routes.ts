import { Router, type RequestHandler } from "express";
import { PrismaClient } from "@prisma/client";
import { z } from "zod";
import type { ConnectedAccount } from "../channels/adapter.js";
import type { ProviderId } from "../channels/catalog.js";
import { getProvider } from "../channels/catalog.js";
import { createEmailAdapterRegistry } from "./registry.js";
import { ProviderRateLimitError } from "./http-response.js";
import type { GmailQuotaGate } from "./google-adapter.js";
import type { MicrosoftGraphQuotaGate } from "./microsoft-adapter.js";
import type { UnipileEmailQuotaGate } from "./unipile-email-adapter.js";
import type { NativeEmailQuotaGate } from "./native-imap-smtp-adapter.js";
import { ProviderQuotaUnavailableError } from "../security/provider-quota.js";
import { markEmailReconnectRequired, resolveEmailAccessToken, resolveNativeImapSmtpCredentials } from "./token-resolver.js";
import type { EmailComposeInput, EmailProviderAdapter } from "./types.js";

const addressSchema = z.object({
  address: z.string().email().max(320),
  name: z.string().max(200).optional(),
});
const composeSchema = z.object({
  to: z.array(addressSchema).min(1).max(100),
  cc: z.array(addressSchema).max(100).optional(),
  bcc: z.array(addressSchema).max(100).optional(),
  subject: z.string().max(998),
  textBody: z.string().max(1_000_000).optional(),
  htmlBody: z.string().max(1_000_000).optional(),
  attachments: z.array(z.object({
    fileName: z.string().min(1).max(255).refine((value) => !/[\r\n\x00-\x1f\x7f]/.test(value), "Attachment filename contains invalid characters"),
    mimeType: z.string().regex(/^[a-z0-9!#\$&^_.+-]+\/[a-z0-9!#\$&^_.+-]+$/i).max(127),
    // Cap each attachment at 3 MiB decoded; larger Microsoft Graph files require an upload session.
    contentBase64: z.string().min(4).max(4_194_304)
      .regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/)
      // Buffer.from is permissive about non-zero unused pad bits; require one canonical encoding.
      .refine((value) => Buffer.from(value, "base64").toString("base64") === value),
  })).max(10).optional(),
  threadId: z.string().max(512).optional(),
  idempotencyKey: z.string().min(8).max(128),
}).refine((value) => value.textBody !== undefined || value.htmlBody !== undefined, {
  message: "A text or HTML body is required",
}).superRefine((value, context) => {
  const totalAttachmentBytes = (value.attachments ?? []).reduce(
    (total, attachment) => total + Buffer.from(attachment.contentBase64, "base64").byteLength,
    0,
  );
  // Bound aggregate decoded memory/provider payload size, not just each individual file.
  if (totalAttachmentBytes > 9 * 1024 * 1024) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["attachments"],
      message: "Combined attachments must not exceed 9 MiB",
    });
  }
});

function respondEmailProviderQuotaLimit(response: Parameters<RequestHandler>[1], error: unknown): boolean {
  if (error instanceof ProviderQuotaUnavailableError) {
    response.status(503).json({ error: "Email provider quota service is unavailable" });
    return true;
  }
  if (!(error instanceof ProviderRateLimitError)) return false;
  if (error.retryAfterMs !== undefined) {
    response.setHeader("Retry-After", String(Math.max(1, Math.ceil(error.retryAfterMs / 1000))));
  }
  response.status(429).json({ error: "Email provider quota limit reached", retryAfterMs: error.retryAfterMs });
  return true;
}

export function emailAttachmentErrorResponse(error: unknown): { status: number; error: string } {
  const detail = error instanceof Error ? error.message : "";
  if (detail.includes("attachment exceeds the 10 MiB retrieval limit")) {
    return { status: 413, error: "Email attachment exceeds the 10 MiB retrieval limit" };
  }
  // Provider response bodies can contain account or request details; never echo them to clients.
  return { status: 502, error: "Could not download email attachment" };
}

export function isDefinitiveEmailSendRejection(error: unknown): boolean {
  // Typed quota errors are raised before provider I/O or represent an explicit
  // provider throttle response; neither can have accepted the outbound message.
  if (error instanceof ProviderRateLimitError) return true;
  if (typeof error === "object" && error !== null) {
    const detail = error as { code?: unknown; responseCode?: unknown };
    if (typeof detail.responseCode === "number" && detail.responseCode >= 400 && detail.responseCode <= 599) {
      return true;
    }
    if (typeof detail.code === "string" && ["EAUTH", "EENVELOPE", "EMESSAGE"].includes(detail.code)) {
      return true;
    }
  }
  const message = error instanceof Error ? error.message : "";
  const providerResponse = /^(?:Gmail API|Microsoft Graph) (4\d\d):/.exec(message);
  if (!providerResponse) return false;
  const status = Number(providerResponse[1]);
  // A timeout-like HTTP response can still leave the provider's side effect uncertain.
  return status !== 408 && status !== 425;
}

export type EmailProviderOperation = "folders" | "conversations" | "messages" | "send" | "mark-read" | "archive";

export function emailProviderErrorResponse(operation: EmailProviderOperation): { status: number; error: string } {
  const messages: Record<EmailProviderOperation, string> = {
    folders: "Could not list email folders",
    conversations: "Could not load email conversations",
    messages: "Could not read email messages",
    send: "Email delivery failed",
    "mark-read": "Could not update email read state",
    archive: "Could not archive email conversations",
  };
  // Provider response bodies may contain mailbox metadata or diagnostic details.
  return { status: 502, error: messages[operation] };
}

export function createEmailInboxRouter(prisma: PrismaClient, requireAuth: RequestHandler, gmailQuotaGate?: GmailQuotaGate, microsoftGraphQuotaGate?: MicrosoftGraphQuotaGate, unipileEmailQuotaGate?: UnipileEmailQuotaGate, nativeEmailQuotaGate?: NativeEmailQuotaGate): Router {
  const router = Router();

  async function loadMailbox(request: Parameters<RequestHandler>[0], response: Parameters<RequestHandler>[1]) {
    const auth = request.auth;
    if (!auth) {
      response.status(401).json({ error: "Authentication required" });
      return undefined;
    }
    const account = await prisma.channelAccount.findFirst({
      where: {
        id: String(request.params.accountId),
        agentId: String(request.params.agentId),
        tenantId: auth.tenantId,
        status: "CONNECTED",
        provider: { in: ["GMAIL", "OUTLOOK", "IMAP_SMTP"] },
      },
      include: { credential: true },
    });
    if (!account) {
      response.status(404).json({ error: "Connected email account not found" });
      return undefined;
    }
    const providerId = account.provider.toLowerCase() as ProviderId;
    const definition = getProvider(providerId);
    if (!definition) {
      response.status(400).json({ error: "Unsupported email provider" });
      return undefined;
    }
    const connected: ConnectedAccount = {
      provider: providerId,
      externalAccountId: account.externalAccountId,
      displayName: account.displayName ?? undefined,
      address: account.emailAddress ?? undefined,
      capabilities: definition.capabilities,
      metadata: {
        ...(account.metadata && typeof account.metadata === "object" && !Array.isArray(account.metadata)
          ? account.metadata as Record<string, unknown>
          : {}),
        channelAccountId: account.id,
        tenantId: account.tenantId,
      },
    };
    const adapter = createEmailAdapterRegistry(
      () => resolveEmailAccessToken(prisma, account.id),
      (nativeAccount) => resolveNativeImapSmtpCredentials(
        prisma,
        String(nativeAccount.metadata?.channelAccountId ?? ""),
      ),
      gmailQuotaGate,
      microsoftGraphQuotaGate,
      unipileEmailQuotaGate,
      nativeEmailQuotaGate,
    ).get(providerId, connected);
    if (!adapter) {
      response.status(501).json({ error: "Email adapter is not available" });
      return undefined;
    }
    return { account, connected, adapter };
  }

  // Cross-account inbox reads the locally synchronized mailbox snapshot. Provider
  // calls remain account-scoped for actions that mutate remote mailbox state.
  router.get("/agents/:agentId/inbox/threads", requireAuth, async (request, response) => {
    const auth = request.auth;
    if (!auth) {
      response.status(401).json({ error: "Authentication required" });
      return;
    }
    const agentId = String(request.params.agentId);
    const limit = Math.min(Math.max(Math.trunc(Number(request.query.limit) || 30), 1), 100);
    const cursorValue = typeof request.query.cursor === "string" ? request.query.cursor : undefined;
    let cursor: { lastMessageAt: string | null; id: string } | undefined;
    if (cursorValue && cursorValue.length > 1024) {
      response.status(400).json({ error: "Invalid inbox cursor" });
      return;
    }
    if (cursorValue) {
      try {
        const decoded = JSON.parse(Buffer.from(cursorValue, "base64url").toString("utf8")) as unknown;
        if (
          typeof decoded !== "object" || decoded === null ||
          !("id" in decoded) || typeof decoded.id !== "string" || decoded.id.length < 1 || decoded.id.length > 128 ||
          !("lastMessageAt" in decoded) ||
          (decoded.lastMessageAt !== null && typeof decoded.lastMessageAt !== "string") ||
          (typeof decoded.lastMessageAt === "string" && !Number.isFinite(Date.parse(decoded.lastMessageAt)))
        ) throw new Error("Invalid cursor");
        cursor = { id: decoded.id, lastMessageAt: decoded.lastMessageAt };
      } catch {
        response.status(400).json({ error: "Invalid inbox cursor" });
        return;
      }
    }
    try {
      const accounts = await prisma.channelAccount.findMany({
        where: {
          tenantId: auth.tenantId,
          agentId,
          status: "CONNECTED",
          provider: { in: ["GMAIL", "OUTLOOK", "IMAP_SMTP"] },
        },
        select: { id: true, provider: true, emailAddress: true, displayName: true },
      });
      if (accounts.length === 0) {
        response.json({ items: [], nextCursor: undefined });
        return;
      }
      const accountById = new Map(accounts.map((account) => [account.id, account]));
      const items = await prisma.conversation.findMany({
        where: {
          channelAccountId: { in: accounts.map((account) => account.id) },
          ...(cursor ? {
            OR: cursor.lastMessageAt === null
              ? [{ lastMessageAt: null, id: { lt: cursor.id } }]
              : [
                  { lastMessageAt: { lt: new Date(cursor.lastMessageAt!) } },
                  { lastMessageAt: new Date(cursor.lastMessageAt!), id: { lt: cursor.id } },
                  { lastMessageAt: null },
                ],
          } : {}),
        },
        orderBy: [{ lastMessageAt: { sort: "desc", nulls: "last" } }, { id: "desc" }],
        take: limit + 1,
        select: {
          id: true,
          channelAccountId: true,
          externalThreadId: true,
          subject: true,
          participantSummary: true,
          lastMessageAt: true,
          unreadCount: true,
        },
      });
      const hasMore = items.length > limit;
      const page = items.slice(0, limit);
      const last = page.at(-1);
      const nextCursor = hasMore && last
        ? Buffer.from(JSON.stringify({ id: last.id, lastMessageAt: last.lastMessageAt?.toISOString() ?? null })).toString("base64url")
        : undefined;
      response.json({
        items: page.flatMap((item) => {
          const account = accountById.get(item.channelAccountId);
          if (!account) return [];
          return [{
            externalThreadId: item.externalThreadId,
            subject: item.subject ?? undefined,
            participants: Array.isArray(item.participantSummary) ? item.participantSummary : [],
            lastMessageAt: item.lastMessageAt?.toISOString(),
            unreadCount: item.unreadCount,
            accountId: account.id,
            provider: account.provider,
            accountAddress: account.emailAddress,
            accountName: account.displayName,
          }];
        }),
        nextCursor,
      });
    } catch {
      response.status(500).json({ error: "Could not load unified inbox" });
    }
  });

  const base = "/agents/:agentId/email/accounts/:accountId";

  router.get(base + "/deliveries", requireAuth, async (request, response) => {
    const auth = request.auth;
    if (!auth) {
      response.status(401).json({ error: "Authentication required" });
      return;
    }
    const idempotencyKey = typeof request.query.idempotencyKey === "string" ? request.query.idempotencyKey : "";
    if (idempotencyKey.length < 8 || idempotencyKey.length > 128) {
      response.status(400).json({ error: "Invalid idempotency key" });
      return;
    }
    const account = await prisma.channelAccount.findFirst({
      where: {
        id: String(request.params.accountId),
        agentId: String(request.params.agentId),
        tenantId: auth.tenantId,
        provider: { in: ["GMAIL", "OUTLOOK", "IMAP_SMTP"] },
      },
      select: { id: true },
    });
    if (!account) {
      response.status(404).json({ error: "Email account not found" });
      return;
    }
    const delivery = await prisma.outboundDelivery.findUnique({
      where: {
        channelAccountId_idempotencyKey: {
          channelAccountId: account.id,
          idempotencyKey,
        },
      },
      select: {
        status: true,
        externalMessageId: true,
        errorCode: true,
        createdAt: true,
        updatedAt: true,
      },
    });
    if (!delivery) {
      response.status(404).json({ error: "Email delivery not found" });
      return;
    }
    response.setHeader("Cache-Control", "private, no-store");
    response.json({
      status: delivery.status,
      externalMessageId: delivery.externalMessageId ?? undefined,
      errorCode: delivery.errorCode ?? undefined,
      createdAt: delivery.createdAt,
      updatedAt: delivery.updatedAt,
    });
  });
  router.get(base + "/folders", requireAuth, async (request, response) => {
    const mailbox = await loadMailbox(request, response);
    if (!mailbox) return;
    try {
      response.json({ folders: await mailbox.adapter.listFolders(mailbox.connected) });
    } catch (error) {
      if (respondEmailProviderQuotaLimit(response, error)) return;
      const safeError = emailProviderErrorResponse("folders");
      response.status(safeError.status).json({ error: safeError.error });
    }
  });

  router.get(base + "/threads", requireAuth, async (request, response) => {
    const mailbox = await loadMailbox(request, response);
    if (!mailbox) return;
    const limit = Math.min(Math.max(Number(request.query.limit) || 30, 1), 100);
    try {
      const result = await mailbox.adapter.listThreads({
        account: mailbox.connected,
        folderId: typeof request.query.folderId === "string" ? request.query.folderId : undefined,
        query: typeof request.query.query === "string" ? request.query.query.slice(0, 500) : undefined,
        cursor: typeof request.query.cursor === "string" ? request.query.cursor : undefined,
        limit,
      });
      response.json(result);
    } catch (error) {
      if (respondEmailProviderQuotaLimit(response, error)) return;
      const safeError = emailProviderErrorResponse("conversations");
      response.status(safeError.status).json({ error: safeError.error });
    }
  });

  router.get(base + "/threads/:threadId/messages", requireAuth, async (request, response) => {
    const mailbox = await loadMailbox(request, response);
    if (!mailbox) return;
    const limit = Math.min(Math.max(Number(request.query.limit) || 50, 1), 100);
    try {
      const result = await mailbox.adapter.listThreadMessages({
        account: mailbox.connected,
        threadId: String(request.params.threadId),
        cursor: typeof request.query.cursor === "string" ? request.query.cursor : undefined,
        limit,
      });
      response.json(result);
    } catch (error) {
      if (respondEmailProviderQuotaLimit(response, error)) return;
      const safeError = emailProviderErrorResponse("messages");
      response.status(safeError.status).json({ error: safeError.error });
    }
  });

  async function sendWithIdempotency(
    request: Parameters<RequestHandler>[0],
    response: Parameters<RequestHandler>[1],
    action: (input: EmailComposeInput, adapter: EmailProviderAdapter) => Promise<{ externalMessageId: string; threadId?: string }>,
  ) {
    const mailbox = await loadMailbox(request, response);
    if (!mailbox) return;
    const parsed = composeSchema.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: "Invalid email message", details: parsed.error.flatten() });
      return;
    }
    const input: EmailComposeInput = { account: mailbox.connected, ...parsed.data };
    const key = parsed.data.idempotencyKey;
    const where = { channelAccountId_idempotencyKey: { channelAccountId: mailbox.account.id, idempotencyKey: key } };
    try {
      const prior = await prisma.outboundDelivery.findUnique({ where });
      if (prior?.status === "SENT") {
        response.json({ sent: true, duplicate: true, externalMessageId: prior.externalMessageId });
        return;
      }
      if (prior?.status === "PROCESSING") {
        response.status(409).json({ error: "This send request is already being processed" });
        return;
      }
      if (prior) {
        if (prior.status !== "FAILED") {
          response.status(409).json({ error: "This send request cannot be retried in its current state" });
          return;
        }
        const retryAfterAt = prior.retryAfterAt instanceof Date ? prior.retryAfterAt : null;
        if (retryAfterAt && retryAfterAt.getTime() > Date.now()) {
          const retryAfterMs = retryAfterAt.getTime() - Date.now();
          response.setHeader("Retry-After", String(Math.max(1, Math.ceil(retryAfterMs / 1000))));
          response.status(429).json({ error: "This email send is waiting for the provider retry window", retryAfterMs });
          return;
        }
        const retryNow = new Date();
        const claimed = await prisma.outboundDelivery.updateMany({
          where: {
            id: prior.id,
            status: "FAILED",
            OR: [{ retryAfterAt: null }, { retryAfterAt: { lte: retryNow } }],
          },
          data: { status: "PROCESSING", errorCode: null, retryAfterAt: null },
        });
        if (claimed.count !== 1) {
          response.status(409).json({ error: "This send request is already being processed" });
          return;
        }
      } else {
        await prisma.outboundDelivery.create({
          data: {
            tenantId: mailbox.account.tenantId,
            agentId: mailbox.account.agentId,
            channelAccountId: mailbox.account.id,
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

    let result: { externalMessageId: string; threadId?: string };
    try {
      result = await action(input, mailbox.adapter);
    } catch (error) {
      if (error instanceof ProviderQuotaUnavailableError) {
        await prisma.outboundDelivery.updateMany({
          where: { channelAccountId: mailbox.account.id, idempotencyKey: key, status: "PROCESSING" },
          data: { status: "FAILED", errorCode: "QUOTA_SERVICE_UNAVAILABLE", retryAfterAt: null },
        }).catch(() => undefined);
        response.status(503).json({ error: "Email provider quota service is unavailable", deliveryStatus: "FAILED" });
        return;
      }
      if (/^(?:Gmail API|Microsoft Graph) 401:/.test(error instanceof Error ? error.message : "")) {
        await markEmailReconnectRequired(prisma, {
          id: mailbox.account.id,
          tenantId: mailbox.account.tenantId,
          agentId: mailbox.account.agentId,
          provider: mailbox.account.provider as "GMAIL" | "OUTLOOK",
        }).catch(() => false);
      }
      if (isDefinitiveEmailSendRejection(error)) {
        const rateLimited = error instanceof ProviderRateLimitError;
        await prisma.outboundDelivery.update({
          where,
          data: {
            status: "FAILED",
            errorCode: rateLimited ? "PROVIDER_RATE_LIMITED" : "PROVIDER_SEND_FAILED",
            retryAfterAt: rateLimited && error.retryAfterMs !== undefined
              ? new Date(Date.now() + error.retryAfterMs)
              : null,
          },
        }).catch(() => undefined);
      } else {
        // A timeout, reset, or 5xx may happen after the provider accepted the
        // message. Keep the idempotency reservation so a retry cannot duplicate it.
        console.error("Email provider send outcome is uncertain; retaining idempotency reservation", {
          accountId: mailbox.account.id,
          error,
        });
      }
      if (error instanceof ProviderRateLimitError) {
        if (error.retryAfterMs !== undefined) response.setHeader("Retry-After", String(Math.max(1, Math.ceil(error.retryAfterMs / 1000))));
        response.status(429).json({ error: "Email provider quota limit reached", deliveryStatus: "FAILED", retryAfterMs: error.retryAfterMs });
        return;
      }
      const safeError = emailProviderErrorResponse("send");
      response.status(safeError.status).json({
        error: isDefinitiveEmailSendRejection(error)
          ? safeError.error
          : "Could not confirm whether the provider accepted this email. Do not retry with a new idempotency key.",
        deliveryStatus: isDefinitiveEmailSendRejection(error) ? "FAILED" : "UNKNOWN",
      });
      return;
    }

    try {
      await prisma.outboundDelivery.update({
        where,
        data: { status: "SENT", externalMessageId: result.externalMessageId },
      });
      response.status(202).json({ sent: true, ...result });
    } catch (error) {
      // The provider has already accepted the message. Never mark this delivery
      // FAILED: a client retry could send a duplicate. Leave PROCESSING so the
      // same idempotency key remains blocked until delivery state is reconciled.
      console.error("Provider accepted email but outbound delivery state could not be persisted", {
        accountId: mailbox.account.id,
        error,
      });
      response.status(202).json({ sent: true, ...result, trackingPending: true });
    }
  }

  router.post(base + "/send", requireAuth, async (request, response) => {
    await sendWithIdempotency(request, response, (input, adapter) => adapter.sendEmail(input));
  });

  router.post(base + "/reply", requireAuth, async (request, response) => {
    const inReplyTo = typeof request.body?.inReplyTo === "string" ? request.body.inReplyTo : "";
    if (!inReplyTo) {
      response.status(400).json({ error: "inReplyTo is required" });
      return;
    }
    await sendWithIdempotency(request, response, (input, adapter) => adapter.reply({ ...input, inReplyTo }));
  });

  router.post(base + "/reply-all", requireAuth, async (request, response) => {
    const inReplyTo = typeof request.body?.inReplyTo === "string" ? request.body.inReplyTo : "";
    if (!inReplyTo) {
      response.status(400).json({ error: "inReplyTo is required" });
      return;
    }
    await sendWithIdempotency(request, response, (input, adapter) => adapter.replyAll({ ...input, inReplyTo }));
  });

  router.post(base + "/forward", requireAuth, async (request, response) => {
    const forwardedMessageId = typeof request.body?.forwardedMessageId === "string" ? request.body.forwardedMessageId : "";
    if (!forwardedMessageId) {
      response.status(400).json({ error: "forwardedMessageId is required" });
      return;
    }
    await sendWithIdempotency(request, response, (input, adapter) => adapter.forward({ ...input, forwardedMessageId }));
  });

  router.get(base + "/messages/:messageId/attachments/:attachmentId", requireAuth, async (request, response) => {
    // Attachment contents are private mailbox data and must not be retained by browser or intermediary caches.
    response.setHeader("Cache-Control", "private, no-store");
    response.setHeader("Pragma", "no-cache");
    response.setHeader("X-Content-Type-Options", "nosniff");
    const mailbox = await loadMailbox(request, response);
    if (!mailbox) return;
    const parsed = z.object({
      messageId: z.string().min(1).max(512),
      attachmentId: z.string().min(1).max(512),
    }).safeParse(request.params);
    if (!parsed.success) {
      response.status(400).json({ error: "Invalid attachment reference" });
      return;
    }
    if (!mailbox.adapter.getAttachment) {
      response.status(501).json({ error: "Attachment download is not supported by this email provider" });
      return;
    }
    try {
      const attachment = await mailbox.adapter.getAttachment({
        account: mailbox.connected,
        ...parsed.data,
      });
      response.json(attachment);
    } catch (error) {
      if (respondEmailProviderQuotaLimit(response, error)) return;
      const safeError = emailAttachmentErrorResponse(error);
      response.status(safeError.status).json({ error: safeError.error });
    }
  });

  router.post(base + "/mark-read", requireAuth, async (request, response) => {
    const mailbox = await loadMailbox(request, response);
    if (!mailbox) return;
    const parsed = z.object({ messageIds: z.array(z.string().min(1)).min(1).max(100), read: z.boolean() }).safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: "Invalid mark-read request" });
      return;
    }
    try {
      await mailbox.adapter.markRead({ account: mailbox.connected, ...parsed.data });
      response.status(204).end();
    } catch (error) {
      if (respondEmailProviderQuotaLimit(response, error)) return;
      const safeError = emailProviderErrorResponse("mark-read");
      response.status(safeError.status).json({ error: safeError.error });
    }
  });

  router.post(base + "/archive", requireAuth, async (request, response) => {
    const mailbox = await loadMailbox(request, response);
    if (!mailbox) return;
    const parsed = z.object({ threadIds: z.array(z.string().min(1)).min(1).max(100) }).safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: "Invalid archive request" });
      return;
    }
    try {
      await mailbox.adapter.archive({ account: mailbox.connected, ...parsed.data });
      response.status(204).end();
    } catch (error) {
      if (respondEmailProviderQuotaLimit(response, error)) return;
      const safeError = emailProviderErrorResponse("archive");
      response.status(safeError.status).json({ error: safeError.error });
    }
  });

  return router;
}

