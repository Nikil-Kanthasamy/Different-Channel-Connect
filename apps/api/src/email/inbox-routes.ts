import { Router, type RequestHandler } from "express";
import { PrismaClient } from "@prisma/client";
import { z } from "zod";
import type { ConnectedAccount } from "../channels/adapter.js";
import type { ProviderId } from "../channels/catalog.js";
import { getProvider } from "../channels/catalog.js";
import { createEmailAdapterRegistry } from "./registry.js";
import { resolveEmailAccessToken } from "./token-resolver.js";
import type { EmailComposeInput } from "./types.js";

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
  threadId: z.string().max(512).optional(),
  idempotencyKey: z.string().min(8).max(128),
}).refine((value) => value.textBody !== undefined || value.htmlBody !== undefined, {
  message: "A text or HTML body is required",
});

export function createEmailInboxRouter(prisma: PrismaClient, requireAuth: RequestHandler): Router {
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
        provider: { in: ["GMAIL", "OUTLOOK"] },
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
      metadata: { channelAccountId: account.id },
    };
    const adapter = createEmailAdapterRegistry(() => resolveEmailAccessToken(prisma, account.id)).get(providerId);
    if (!adapter) {
      response.status(501).json({ error: "Email adapter is not available" });
      return undefined;
    }
    return { account, connected, adapter };
  }

  const base = "/agents/:agentId/email/accounts/:accountId";
  router.get(base + "/folders", requireAuth, async (request, response) => {
    const mailbox = await loadMailbox(request, response);
    if (!mailbox) return;
    try {
      response.json({ folders: await mailbox.adapter.listFolders(mailbox.connected) });
    } catch (error) {
      response.status(502).json({ error: error instanceof Error ? error.message : "Could not list folders" });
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
      response.status(502).json({ error: error instanceof Error ? error.message : "Could not load conversations" });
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
      response.status(502).json({ error: error instanceof Error ? error.message : "Could not read messages" });
    }
  });

  async function sendWithIdempotency(
    request: Parameters<RequestHandler>[0],
    response: Parameters<RequestHandler>[1],
    action: (input: EmailComposeInput) => Promise<{ externalMessageId: string; threadId?: string }>,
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
        await prisma.outboundDelivery.update({ where, data: { status: "PROCESSING", errorCode: null } });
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

    try {
      const result = await action(input);
      await prisma.outboundDelivery.update({
        where,
        data: { status: "SENT", externalMessageId: result.externalMessageId },
      });
      response.status(202).json({ sent: true, ...result });
    } catch (error) {
      await prisma.outboundDelivery.update({
        where,
        data: { status: "FAILED", errorCode: "PROVIDER_SEND_FAILED" },
      }).catch(() => undefined);
      response.status(502).json({ error: error instanceof Error ? error.message : "Email delivery failed" });
    }
  }

  router.post(base + "/send", requireAuth, async (request, response) => {
    await sendWithIdempotency(request, response, (input) => {
      const mailboxProvider = String(request.params.providerId ?? "");
      void mailboxProvider;
      return loadSendAdapter(prisma, request).then((adapter) => adapter.sendEmail(input));
    });
  });

  router.post(base + "/reply", requireAuth, async (request, response) => {
    const inReplyTo = typeof request.body?.inReplyTo === "string" ? request.body.inReplyTo : "";
    if (!inReplyTo) {
      response.status(400).json({ error: "inReplyTo is required" });
      return;
    }
    await sendWithIdempotency(request, response, async (input) => {
      const adapter = await loadSendAdapter(prisma, request);
      return adapter.reply({ ...input, inReplyTo });
    });
  });

  router.post(base + "/reply-all", requireAuth, async (request, response) => {
    const inReplyTo = typeof request.body?.inReplyTo === "string" ? request.body.inReplyTo : "";
    if (!inReplyTo) {
      response.status(400).json({ error: "inReplyTo is required" });
      return;
    }
    await sendWithIdempotency(request, response, async (input) => {
      const adapter = await loadSendAdapter(prisma, request);
      return adapter.replyAll({ ...input, inReplyTo });
    });
  });

  router.post(base + "/forward", requireAuth, async (request, response) => {
    const forwardedMessageId = typeof request.body?.forwardedMessageId === "string" ? request.body.forwardedMessageId : "";
    if (!forwardedMessageId) {
      response.status(400).json({ error: "forwardedMessageId is required" });
      return;
    }
    await sendWithIdempotency(request, response, async (input) => {
      const adapter = await loadSendAdapter(prisma, request);
      return adapter.forward({ ...input, forwardedMessageId });
    });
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
      response.status(502).json({ error: error instanceof Error ? error.message : "Could not update read state" });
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
      response.status(502).json({ error: error instanceof Error ? error.message : "Could not archive conversations" });
    }
  });

  return router;
}

async function loadSendAdapter(prisma: PrismaClient, request: Parameters<RequestHandler>[0]) {
  const account = await prisma.channelAccount.findFirst({
    where: {
      id: String(request.params.accountId),
      agentId: String(request.params.agentId),
      tenantId: request.auth!.tenantId,
      status: "CONNECTED",
      provider: { in: ["GMAIL", "OUTLOOK"] },
    },
    select: { id: true, provider: true },
  });
  if (!account) throw new Error("Connected email account not found");
  const adapter = createEmailAdapterRegistry(() => resolveEmailAccessToken(prisma, account.id)).get(account.provider.toLowerCase());
  if (!adapter) throw new Error("Email adapter is not available");
  return adapter;
}
