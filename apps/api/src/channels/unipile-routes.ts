import { createHash, randomBytes } from "node:crypto";
import { Router, type RequestHandler } from "express";
import { PrismaClient, Provider } from "@prisma/client";
import { configuredProviderAccountMaximum, evaluateAccountCapacity, ProviderAccountCapacityError } from "./capacity.js";
import { unipileOrigin, unipileRequest } from "./unipile-client.js";
import { ProviderRateLimitError } from "../email/http-response.js";
import type { ConnectedAccount } from "./adapter.js";
import type { ProviderId } from "./catalog.js";
import type { MessagingQuotaGate } from "./messaging-registry.js";

const HOSTED_PROVIDERS = ["whatsapp", "instagram", "linkedin", "telegram", "imap_smtp"] as const;
type HostedProvider = typeof HOSTED_PROVIDERS[number];

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
function publicApiBase(): string {
  const value = process.env.UNIPILE_WEBHOOK_BASE_URL || process.env.API_BASE_URL;
  if (!value) throw new Error("UNIPILE_WEBHOOK_BASE_URL or API_BASE_URL is required");
  const url = new URL(value);
  if (url.protocol !== "https:" || ["localhost", "127.0.0.1", "::1"].includes(url.hostname)) {
    throw new Error("Unipile callbacks require a public HTTPS API URL; use an HTTPS tunnel for local development");
  }
  return url.origin;
}
function appBase(): string {
  return process.env.APP_BASE_URL || "http://localhost:5173";
}
function providerEnum(provider: HostedProvider): Provider {
  return (provider === "imap_smtp" ? "IMAP_SMTP" : provider.toUpperCase()) as Provider;
}
export function assertUnipileAccountIdentity(requestedId: string, returnedId: string): void {
  if (!requestedId || !returnedId || requestedId !== returnedId) {
    throw new Error("Unipile account identity did not match the callback");
  }
}

function statusFromUnipile(status?: string): "CONNECTED" | "RECONNECT_REQUIRED" | "ERROR" | "PENDING" {
  if (status === "running" || status === "CREATION_SUCCESS" || status === "RECONNECTED") return "CONNECTED";
  if (status === "disconnected" || status === "CREDENTIALS") return "RECONNECT_REQUIRED";
  if (status === "errored" || status === "ERROR" || status === "STOPPED") return "ERROR";
  return "PENDING";
}

export function createUnipileRouter(
  prisma: PrismaClient,
  requireAuth: RequestHandler,
  fetcher: typeof fetch = fetch,
  quotaGate?: MessagingQuotaGate,
): Router {
  const router = Router();

  router.post("/agents/:agentId/providers/:providerId/connect", requireAuth, async (request, response, next) => {
    const providerId = String(request.params.providerId);
    if (!HOSTED_PROVIDERS.includes(providerId as HostedProvider)) {
      next();
      return;
    }
    const auth = request.auth;
    if (!auth) {
      response.status(401).json({ error: "Authentication required" });
      return;
    }
    const provider = providerId as HostedProvider;
    const agent = await prisma.agent.findFirst({
      where: { id: String(request.params.agentId), tenantId: auth.tenantId },
      select: { id: true },
    });
    if (!agent) {
      response.status(404).json({ error: "Agent not found" });
      return;
    }
    const currentCount = await prisma.channelAccount.count({
      where: {
        tenantId: auth.tenantId,
        agentId: agent.id,
        provider: providerEnum(provider),
        status: { not: "DISCONNECTED" },
      },
    });
    const maximum = configuredProviderAccountMaximum();
    const capacity = evaluateAccountCapacity({
      providerId: provider,
      currentCount,
      requestedCount: 1,
      configuredMaximum: maximum,
    });
    if (!capacity?.allowed) {
      response.status(409).json({ error: "Provider account capacity reached", capacity });
      return;
    }

    try {
      const quotaAccount: ConnectedAccount = {
        provider,
        externalAccountId: agent.id,
        capabilities: [],
        metadata: { tenantId: auth.tenantId },
      };
      await quotaGate?.("unipile", "hosted.link", quotaAccount, provider);
      const callbackToken = randomBytes(32).toString("base64url");
      const attempt = await prisma.unipileConnectionAttempt.create({
        data: {
          tenantId: auth.tenantId,
          agentId: agent.id,
          provider: providerEnum(provider),
          callbackTokenHash: hash(callbackToken),
          expiresAt: new Date(Date.now() + 30 * 60 * 1000),
        },
      });
      const apiOrigin = unipileOrigin();
      const callbackUrl = publicApiBase() + "/api/v1/channels/unipile/callback/" + encodeURIComponent(callbackToken);
      const successUrl = new URL("/", appBase());
      successUrl.searchParams.set("connected", provider);
      const failureUrl = new URL("/", appBase());
      failureUrl.searchParams.set("error", "Unipile account connection failed. Please try again.");
      const result = await unipileRequest<{ url?: string }>(
        "/api/v1/hosted/accounts/link",
        {
          method: "POST",
          body: JSON.stringify({
            type: "create",
            providers: [provider === "imap_smtp" ? "imap" : provider],
            api_url: apiOrigin,
            expiresOn: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
            notify_url: callbackUrl,
            name: attempt.id,
            success_redirect_url: successUrl.toString(),
            failure_redirect_url: failureUrl.toString(),
          }),
        },
        fetcher,
      );
      if (!result.url) throw new Error("Unipile returned no hosted authentication URL");
      response.json({ provider, authorizationUrl: result.url, expiresInSeconds: 1800 });
    } catch (error) {
      if (error instanceof ProviderRateLimitError) {
        if (error.retryAfterMs !== undefined) response.setHeader("Retry-After", String(Math.max(0, Math.ceil(error.retryAfterMs / 1000))));
        response.status(429).json({ error: "Unipile is rate limiting authentication setup. Please retry later." });
        return;
      }
      response.status(503).json({
        error: "Could not start Unipile authentication. Check the provider configuration and try again.",
      });
    }
  });

  router.post("/channels/unipile/callback/:callbackToken", async (request, response) => {
    const callbackToken = String(request.params.callbackToken ?? "");
    const name = typeof request.body?.name === "string" ? request.body.name : "";
    const externalAccountId = typeof request.body?.account_id === "string" ? request.body.account_id : "";
    const callbackStatus = typeof request.body?.status === "string" ? request.body.status : "";
    if (!callbackToken || !name || !externalAccountId) {
      response.status(400).json({ error: "Invalid Unipile callback payload" });
      return;
    }
    try {
      const attempt = await prisma.unipileConnectionAttempt.findFirst({
        where: {
          id: name,
          callbackTokenHash: hash(callbackToken),
          usedAt: null,
          expiresAt: { gt: new Date() },
        },
      });
      if (!attempt) {
        response.status(401).json({ error: "Invalid or expired Unipile callback" });
        return;
      }
      const quotaAccount: ConnectedAccount = {
        provider: (attempt.provider === "IMAP_SMTP" ? "imap_smtp" : attempt.provider.toLowerCase()) as ProviderId,
        externalAccountId: attempt.id,
        capabilities: [],
        metadata: { tenantId: attempt.tenantId },
      };
      await quotaGate?.("unipile", "accounts.get", quotaAccount, externalAccountId);
      const accountInfo = await unipileRequest<{
        id: string; name?: string; status?: string; provider?: string; user_id?: string;
      }>("/v2/accounts/" + encodeURIComponent(externalAccountId), {}, fetcher);
      assertUnipileAccountIdentity(externalAccountId, accountInfo.id);
      const expectedProvider = attempt.provider === "IMAP_SMTP" ? "imap" : attempt.provider.toLowerCase();
      if (accountInfo.provider?.toLowerCase() !== expectedProvider) {
        response.status(400).json({ error: "Unipile account provider did not match the requested provider" });
        return;
      }
      const claimed = await prisma.unipileConnectionAttempt.updateMany({
        where: { id: attempt.id, usedAt: null, expiresAt: { gt: new Date() } },
        data: { usedAt: new Date() },
      });
      if (claimed.count !== 1) {
        response.status(409).json({ error: "Unipile callback already processed" });
        return;
      }
      const existing = await prisma.channelAccount.findUnique({
        where: {
          provider_externalAccountId: {
            provider: attempt.provider,
            externalAccountId,
          },
        },
        select: { id: true, tenantId: true, agentId: true, status: true, displayName: true },
      });
      if (existing && (existing.tenantId !== attempt.tenantId || existing.agentId !== attempt.agentId)) {
        response.status(409).json({ error: "This provider account is already linked to another agent" });
        return;
      }

      const account = await prisma.$transaction(async (tx) => {
        const lockKey = attempt.tenantId + ":" + attempt.agentId + ":" + attempt.provider.toLowerCase();
        await tx.$queryRawUnsafe("SELECT pg_advisory_xact_lock(hashtext($1))", lockKey);
        const currentAccount = existing ? await tx.channelAccount.findUnique({ where: { id: existing.id }, select: { status: true } }) : null;
        if (!currentAccount || currentAccount.status === "DISCONNECTED") {
          const activeCount = await tx.channelAccount.count({
            where: {
              tenantId: attempt.tenantId,
              agentId: attempt.agentId,
              provider: attempt.provider,
              status: { not: "DISCONNECTED" },
            },
          });
          const maximum = configuredProviderAccountMaximum();
          const capacity = evaluateAccountCapacity({
            providerId: attempt.provider === "IMAP_SMTP" ? "imap_smtp" : attempt.provider.toLowerCase(),
            currentCount: activeCount,
            requestedCount: 1,
            configuredMaximum: maximum,
          });
          if (!capacity?.allowed) throw new ProviderAccountCapacityError();
        }
        const status = statusFromUnipile(accountInfo.status ?? callbackStatus);
        const saved = existing
          ? await tx.channelAccount.update({
              where: { id: existing.id },
              data: {
                status,
                displayName: accountInfo.name ?? existing.displayName,
                emailAddress: attempt.provider === "IMAP_SMTP" ? accountInfo.name : undefined,
                connectedAt: status === "CONNECTED" ? new Date() : undefined,
              },
            })
          : await tx.channelAccount.create({
              data: {
                tenantId: attempt.tenantId,
                agentId: attempt.agentId,
                provider: attempt.provider,
                externalAccountId,
                displayName: accountInfo.name,
                emailAddress: attempt.provider === "IMAP_SMTP" ? accountInfo.name : null,
                status,
                connectedAt: status === "CONNECTED" ? new Date() : null,
              },
            });
        await tx.auditLog.create({
          data: {
            tenantId: attempt.tenantId,
            agentId: attempt.agentId,
            action: "channel_account.connected",
            resourceType: "channel_account",
            resourceId: saved.id,
            metadata: { provider: attempt.provider.toLowerCase(), externalAccountId },
          },
        });
        return saved;
      });
      response.json({ received: true, accountId: account.id, status: account.status });
    } catch (error) {
      if (error instanceof ProviderRateLimitError) {
        if (error.retryAfterMs !== undefined) response.setHeader("Retry-After", String(Math.max(0, Math.ceil(error.retryAfterMs / 1000))));
        response.status(429).json({ error: "Unipile is rate limiting account verification. Please retry later." });
        return;
      }
      const isCapacityError = error instanceof ProviderAccountCapacityError;
      response.status(isCapacityError ? 409 : 503).json({ error: isCapacityError ? "Unipile account capacity reached." : "Could not complete Unipile account connection." });
    }
  });

  return router;
}

