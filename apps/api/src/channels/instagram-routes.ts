import { createHash } from "node:crypto";
import { Router, type RequestHandler } from "express";
import { Prisma, PrismaClient, Provider } from "@prisma/client";
import { z } from "zod";
import { configuredProviderAccountMaximum, evaluateAccountCapacity, ProviderAccountCapacityError } from "./capacity.js";
import { getInstagramProfile, refreshInstagramLongLivedToken, sendInstagramReaction } from "./instagram-cloud.js";
import { decodeActiveEncryptionKey, decodeEncryptionKeyring, decryptSecret, encryptSecret } from "../security/token-crypto.js";
import { ProviderRateLimitError } from "../email/http-response.js";
import { ProviderQuotaUnavailableError } from "../security/provider-quota.js";
import type { ConnectedAccount } from "./adapter.js";
import type { MessagingQuotaGate } from "./messaging-registry.js";

function sealAccessToken(token: string): Uint8Array<ArrayBuffer> {
  const encrypted = encryptSecret(token, decodeActiveEncryptionKey(), process.env.TOKEN_ENCRYPTION_KEY_ID || "local-v1");
  const serialized = Buffer.from(JSON.stringify(encrypted), "utf8");
  const output = new Uint8Array(new ArrayBuffer(serialized.length));
  output.set(serialized);
  return output;
}

const connectSchema = z.object({
  accessToken: z.string().trim().min(20).max(4096),
  displayName: z.string().trim().min(1).max(200).optional(),
});

function quotaAccount(tenantId: string, externalAccountId: string): ConnectedAccount {
  return {
    provider: "instagram",
    externalAccountId,
    capabilities: [],
    metadata: { tenantId },
  };
}

function openAccessToken(cipher: Uint8Array | null): string {
  if (!cipher) throw new Error("Instagram access token is not configured for this account");
  const encrypted = JSON.parse(Buffer.from(cipher).toString("utf8"));
  return decryptSecret(encrypted, decodeEncryptionKeyring());
}

export function createInstagramRouter(
  prisma: PrismaClient,
  requireAuth: RequestHandler,
  fetcher: typeof fetch = fetch,
  quotaGate?: MessagingQuotaGate,
): Router {
  const router = Router();
  router.post("/agents/:agentId/providers/instagram/:accountId/refresh", requireAuth, async (request, response) => {
    const auth = request.auth;
    if (!auth) { response.status(401).json({ error: "Authentication required" }); return; }
    const account = await prisma.channelAccount.findFirst({
      where: {
        id: String(request.params.accountId),
        agentId: String(request.params.agentId),
        tenantId: auth.tenantId,
        provider: Provider.INSTAGRAM,
        status: "CONNECTED",
      },
      select: { id: true, agentId: true, tenantId: true },
    });
    if (!account) { response.status(404).json({ error: "Connected Instagram account not found" }); return; }
    const credential = await prisma.encryptedCredential.findUnique({
      where: { channelAccountId: account.id },
      select: { accessTokenCipher: true },
    });
    let refreshed;
    try {
      await quotaGate?.("instagram", "token.refresh", quotaAccount(account.tenantId, account.id), account.id);
      refreshed = await refreshInstagramLongLivedToken(openAccessToken(credential?.accessTokenCipher ?? null), fetcher);
    } catch (error) {
      if (error instanceof ProviderRateLimitError) {
        if (error.retryAfterMs !== undefined) response.setHeader("Retry-After", String(Math.max(0, Math.ceil(error.retryAfterMs / 1000))));
        response.status(429).json({ error: "Instagram is rate limiting token refresh. Please retry later." });
        return;
      }
      if (error instanceof ProviderQuotaUnavailableError) {
        response.status(503).json({ error: "Instagram quota service is temporarily unavailable. Retry token refresh later." });
        return;
      }
      response.status(400).json({ error: "Instagram token refresh failed. Reconnect the account or verify its permissions." });
      return;
    }
    const expiresAt = new Date(Date.now() + refreshed.expiresIn * 1000);
    try {
      await prisma.$transaction(async (tx) => {
        await tx.encryptedCredential.update({
          where: { channelAccountId: account.id },
          data: {
            accessTokenCipher: sealAccessToken(refreshed.accessToken),
            encryptionKeyId: process.env.TOKEN_ENCRYPTION_KEY_ID || "local-v1",
            expiresAt,
          },
        });
        await tx.auditLog.create({
          data: {
            tenantId: auth.tenantId,
            agentId: account.agentId,
            action: "channel_account.token_refreshed",
            resourceType: "channel_account",
            resourceId: account.id,
            metadata: { provider: "instagram", expiresAt: expiresAt.toISOString() } as Prisma.InputJsonValue,
          },
        });
      });
      response.status(200).json({ accountId: account.id, expiresAt });
    } catch {
      response.status(503).json({ error: "Could not persist refreshed Instagram credentials" });
    }
  });

  router.post("/agents/:agentId/providers/instagram/connect", requireAuth, async (request, response) => {
    const auth = request.auth;
    if (!auth) { response.status(401).json({ error: "Authentication required" }); return; }
    const parsed = connectSchema.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: "Invalid Instagram Login connection details", details: parsed.error.flatten() });
      return;
    }
    const agent = await prisma.agent.findFirst({
      where: { id: String(request.params.agentId), tenantId: auth.tenantId },
      select: { id: true },
    });
    if (!agent) { response.status(404).json({ error: "Agent not found" }); return; }
    const version = process.env.INSTAGRAM_GRAPH_API_VERSION || "";
    let profile;
    try {
      const tokenIdentity = createHash("sha256").update(parsed.data.accessToken).digest("hex");
      await quotaGate?.("instagram", "profile.verify", quotaAccount(auth.tenantId, tokenIdentity), tokenIdentity);
      profile = await getInstagramProfile(parsed.data.accessToken, version, fetcher);
    } catch (error) {
      if (error instanceof ProviderRateLimitError) {
        if (error.retryAfterMs !== undefined) response.setHeader("Retry-After", String(Math.max(0, Math.ceil(error.retryAfterMs / 1000))));
        response.status(429).json({ error: "Instagram is rate limiting connection verification. Please retry later." });
        return;
      }
      if (error instanceof ProviderQuotaUnavailableError) {
        response.status(503).json({ error: "Instagram quota service is temporarily unavailable. Retry connection verification later." });
        return;
      }
      response.status(400).json({ error: "Instagram token verification failed. Check the access token and permissions." });
      return;
    }
    const provider = Provider.INSTAGRAM;
    const existing = await prisma.channelAccount.findUnique({
      where: { provider_externalAccountId: { provider, externalAccountId: profile.id } },
      select: { id: true, tenantId: true, agentId: true, status: true },
    });
    if (existing && (existing.tenantId !== auth.tenantId || existing.agentId !== agent.id)) {
      response.status(409).json({ error: "This Instagram account is already connected to another agent" });
      return;
    }
    try {
      const account = await prisma.$transaction(async (tx) => {
        const lockKey = auth.tenantId + ":" + agent.id + ":instagram";
        await tx.$queryRawUnsafe("SELECT pg_advisory_xact_lock(hashtext($1))", lockKey);
        const currentAccount = existing ? await tx.channelAccount.findUnique({ where: { id: existing.id }, select: { status: true } }) : null;
        if (!currentAccount || currentAccount.status === "DISCONNECTED") {
          const count = await tx.channelAccount.count({
            where: { tenantId: auth.tenantId, agentId: agent.id, provider, status: { not: "DISCONNECTED" } },
          });
          const maximum = configuredProviderAccountMaximum();
          const capacity = evaluateAccountCapacity({
            providerId: "instagram", currentCount: count, requestedCount: 1, configuredMaximum: maximum,
          });
          if (!capacity?.allowed) throw new ProviderAccountCapacityError();
        }
        const saved = existing
          ? await tx.channelAccount.update({
              where: { id: existing.id },
              data: {
                status: "CONNECTED",
                displayName: parsed.data.displayName ?? profile.username ?? profile.id,
                metadata: { username: profile.username, authType: "instagram_login" } as Prisma.InputJsonValue,
                capabilities: ["list_accounts", "list_conversations", "read_messages", "send_messages", "react_to_messages", "webhooks"] as Prisma.InputJsonValue,
                connectedAt: new Date(),
              },
            })
          : await tx.channelAccount.create({
              data: {
                tenantId: auth.tenantId, agentId: agent.id, provider,
                externalAccountId: profile.id,
                displayName: parsed.data.displayName ?? profile.username ?? profile.id,
                status: "CONNECTED",
                capabilities: ["list_accounts", "list_conversations", "read_messages", "send_messages", "react_to_messages", "webhooks"] as Prisma.InputJsonValue,
                metadata: { username: profile.username, authType: "instagram_login" } as Prisma.InputJsonValue,
                connectedAt: new Date(),
              },
            });
        await tx.encryptedCredential.upsert({
          where: { channelAccountId: saved.id },
          create: {
            channelAccountId: saved.id,
            accessTokenCipher: sealAccessToken(parsed.data.accessToken),
            encryptionKeyId: process.env.TOKEN_ENCRYPTION_KEY_ID || "local-v1",
            scopes: ["instagram_business_basic", "instagram_business_manage_messages"],
          },
          update: {
            accessTokenCipher: sealAccessToken(parsed.data.accessToken),
            encryptionKeyId: process.env.TOKEN_ENCRYPTION_KEY_ID || "local-v1",
            expiresAt: null,
            scopes: ["instagram_business_basic", "instagram_business_manage_messages"],
          },
        });
        await tx.auditLog.create({
          data: {
            tenantId: auth.tenantId, agentId: agent.id,
            action: "channel_account.connected", resourceType: "channel_account",
            resourceId: saved.id,
            metadata: { provider: "instagram", instagramUserId: profile.id, authType: "instagram_login" } as Prisma.InputJsonValue,
          },
        });
        return saved;
      });
      response.status(201).json({
        account: { id: account.id, provider: "instagram", displayName: account.displayName, username: profile.username, status: account.status },
      });
    } catch (error) {
      const isCapacityError = error instanceof ProviderAccountCapacityError;
      if (isCapacityError) { response.status(409).json({ error: "Instagram account capacity reached." }); return; }
      if (typeof error === "object" && error !== null && "code" in error && error.code === "P2002") {
        response.status(409).json({ error: "This Instagram account is already connected" }); return;
      }
      response.status(503).json({ error: "Could not save Instagram account connection" });
    }
  });

  router.post("/agents/:agentId/providers/instagram/:accountId/conversations/:conversationId/messages/:messageId/reaction", requireAuth, async (request, response) => {
    const auth = request.auth;
    if (!auth) { response.status(401).json({ error: "Authentication required" }); return; }
    const parsed = z.object({
      action: z.enum(["react", "unreact"]),
      emoji: z.string().min(1).max(16).optional(),
    }).safeParse(request.body);
    if (!parsed.success || (parsed.success && parsed.data.action === "react" && !parsed.data.emoji)) {
      response.status(400).json({ error: "Provide action react with an emoji, or unreact" });
      return;
    }
    const account = await prisma.channelAccount.findFirst({
      where: {
        id: String(request.params.accountId), agentId: String(request.params.agentId),
        tenantId: auth.tenantId, provider: Provider.INSTAGRAM, status: "CONNECTED",
      },
      select: { id: true, externalAccountId: true, agentId: true, tenantId: true },
    });
    if (!account) { response.status(404).json({ error: "Connected Instagram account not found" }); return; }
    const conversation = await prisma.conversation.findFirst({
      where: { externalThreadId: String(request.params.conversationId), channelAccountId: account.id },
      select: { id: true },
    });
    if (!conversation) { response.status(404).json({ error: "Instagram conversation not found" }); return; }
    const message = await prisma.message.findFirst({
      where: {
        externalMessageId: String(request.params.messageId), conversationId: conversation.id, direction: "INBOUND",
        senderExternalId: { not: null },
      },
      select: { id: true, externalMessageId: true, senderExternalId: true },
    });
    if (!message?.senderExternalId) {
      response.status(404).json({ error: "Inbound Instagram message not found" });
      return;
    }
    const connected: ConnectedAccount = {
      provider: "instagram",
      externalAccountId: account.externalAccountId,
      capabilities: [],
      metadata: { channelAccountId: account.id, tenantId: account.tenantId },
    };
    try {
      await quotaGate?.("instagram", "messages.react", connected, message.senderExternalId);
    } catch (error) {
      if (error instanceof ProviderRateLimitError) {
        if (error.retryAfterMs !== undefined) response.setHeader("Retry-After", String(Math.max(0, Math.ceil(error.retryAfterMs / 1000))));
        response.status(429).json({ error: "Instagram is rate limiting reactions. Please retry later." });
        return;
      }
      response.status(503).json({ error: "Instagram quota service is unavailable" });
      return;
    }
    const credential = await prisma.encryptedCredential.findUnique({
      where: { channelAccountId: account.id }, select: { accessTokenCipher: true },
    });
    let acceptedAt: Date;
    try {
      const result = await sendInstagramReaction({
        instagramUserId: account.externalAccountId,
        accessToken: openAccessToken(credential?.accessTokenCipher ?? null),
        recipientId: message.senderExternalId,
        messageId: message.externalMessageId,
        action: parsed.data.action,
        emoji: parsed.data.emoji,
        graphApiVersion: process.env.INSTAGRAM_GRAPH_API_VERSION || "",
      }, fetcher);
      acceptedAt = result.acceptedAt;
    } catch (error) {
      if (error instanceof ProviderRateLimitError) {
        if (error.retryAfterMs !== undefined) response.setHeader("Retry-After", String(Math.max(0, Math.ceil(error.retryAfterMs / 1000))));
        response.status(429).json({ error: "Instagram is rate limiting reactions. Please retry later." });
        return;
      }
      response.status(502).json({ error: "Instagram reaction could not be sent. Check the account permissions and try again." });
      return;
    }
    try {
      await prisma.auditLog.create({
        data: {
          tenantId: auth.tenantId, agentId: account.agentId,
          action: parsed.data.action === "react" ? "instagram.message.reacted" : "instagram.message.unreacted",
          resourceType: "message", resourceId: message.id,
          metadata: { provider: "instagram", ...(parsed.data.action === "react" && parsed.data.emoji ? { emoji: parsed.data.emoji } : {}) } as Prisma.InputJsonValue,
        },
      });
    } catch (error) {
      // The provider already accepted the reaction. Do not turn an audit-store
      // outage into an apparent provider failure that encourages a retry.
      console.error("Instagram reaction was accepted but audit log persistence failed", {
        accountId: account.id,
        messageId: message.id,
        error,
      });
    }
    response.status(200).json({ acceptedAt });
  });

  return router;
}
