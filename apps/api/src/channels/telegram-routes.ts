import { Router, type RequestHandler } from "express";
import { randomBytes } from "node:crypto";
import { Prisma, PrismaClient, Provider } from "@prisma/client";
import { z } from "zod";
import { configuredProviderAccountMaximum, evaluateAccountCapacity, ProviderAccountCapacityError } from "./capacity.js";
import { decodeActiveEncryptionKey, encryptSecret } from "../security/token-crypto.js";
import { getTelegramBotProfile, setTelegramWebhook } from "./telegram-bot.js";
import { ProviderRateLimitError } from "../email/http-response.js";
import { ProviderQuotaUnavailableError } from "../security/provider-quota.js";

function sealTelegramToken(token: string): Uint8Array<ArrayBuffer> {
  const encrypted = encryptSecret(token, decodeActiveEncryptionKey(), process.env.TOKEN_ENCRYPTION_KEY_ID || "local-v1");
  const serialized = Buffer.from(JSON.stringify(encrypted), "utf8");
  const output = new Uint8Array(new ArrayBuffer(serialized.length));
  output.set(serialized);
  return output;
}

const connectSchema = z.object({ botToken: z.string().trim().min(20).max(512) });

function sealTelegramSecret(secret: string): Uint8Array<ArrayBuffer> {
  const encrypted = encryptSecret(secret, decodeActiveEncryptionKey(), process.env.TOKEN_ENCRYPTION_KEY_ID || "local-v1");
  const serialized = Buffer.from(JSON.stringify(encrypted), "utf8");
  const output = new Uint8Array(new ArrayBuffer(serialized.length));
  output.set(serialized);
  return output;
}

export type TelegramConnectionQuotaGate = (
  operation: string,
  identity: { tenant: string; account: string },
) => Promise<void>;

export function createTelegramRouter(
  prisma: PrismaClient,
  requireAuth: RequestHandler,
  fetcher: typeof fetch = fetch,
  quotaGate?: TelegramConnectionQuotaGate,
): Router {
  const router = Router();

  router.post("/agents/:agentId/providers/telegram/connect", requireAuth, async (request, response) => {
    const auth = request.auth;
    if (!auth) { response.status(401).json({ error: "Authentication required" }); return; }
    const parsed = connectSchema.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: "Invalid Telegram bot connection details", details: parsed.error.flatten() });
      return;
    }
    const agent = await prisma.agent.findFirst({
      where: { id: String(request.params.agentId), tenantId: auth.tenantId },
      select: { id: true },
    });
    if (!agent) { response.status(404).json({ error: "Agent not found" }); return; }

    let profile;
    const tokenBotId = parsed.data.botToken.split(":", 1)[0] ?? "";
    try {
      if (!/^\d{1,20}$/.test(tokenBotId)) throw new Error("Invalid Telegram bot token");
      await quotaGate?.("bot.profile", { tenant: auth.tenantId, account: tokenBotId });
      profile = await getTelegramBotProfile(parsed.data.botToken, fetcher);
    } catch (error) {
      if (error instanceof ProviderRateLimitError) {
        if (error.retryAfterMs !== undefined) response.setHeader("Retry-After", String(Math.max(0, Math.ceil(error.retryAfterMs / 1000))));
        response.status(429).json({ error: "Telegram is rate limiting bot verification. Please retry later." });
        return;
      }
      if (error instanceof ProviderQuotaUnavailableError) {
        response.status(503).json({ error: "Telegram quota verification is temporarily unavailable. Please retry later." });
        return;
      }
      response.status(400).json({ error: "Telegram bot verification failed. Check the bot token and try again." });
      return;
    }

    const provider = Provider.TELEGRAM;
    const externalAccountId = String(profile.id);
    const apiBaseUrl = process.env.API_BASE_URL || "";
    if (!apiBaseUrl.startsWith("https://")) {
      response.status(503).json({ error: "API_BASE_URL must be configured with a public HTTPS URL for Telegram webhooks" });
      return;
    }
    const webhookSecret = randomBytes(32).toString("base64url");
    const existing = await prisma.channelAccount.findUnique({
      where: { provider_externalAccountId: { provider, externalAccountId } },
      select: { id: true, tenantId: true, agentId: true, status: true },
    });
    if (existing && (existing.tenantId !== auth.tenantId || existing.agentId !== agent.id)) {
      response.status(409).json({ error: "This Telegram bot is already connected to another agent" });
      return;
    }

    const lockKey = auth.tenantId + ":" + agent.id + ":telegram";
    const accessTokenCipher = sealTelegramToken(parsed.data.botToken);
    const secretCipher = sealTelegramSecret(webhookSecret);
    try {
      const account = await prisma.$transaction(async (tx) => {
        await tx.$queryRawUnsafe("SELECT pg_advisory_xact_lock(hashtext($1))", lockKey);
        const currentAccount = existing
          ? await tx.channelAccount.findUnique({ where: { id: existing.id }, select: { status: true } })
          : null;
        if (!currentAccount || currentAccount.status === "DISCONNECTED") {
          const count = await tx.channelAccount.count({
            where: { tenantId: auth.tenantId, agentId: agent.id, provider, status: { not: "DISCONNECTED" } },
          });
          const maximum = configuredProviderAccountMaximum();
          const capacity = evaluateAccountCapacity({
            providerId: "telegram", currentCount: count, requestedCount: 1, configuredMaximum: maximum,
          });
          if (!capacity?.allowed) throw new ProviderAccountCapacityError();
        }
        const saved = existing
          ? await tx.channelAccount.update({
              where: { id: existing.id },
              data: {
                status: "CONNECTED",
                displayName: profile.username ? "@" + profile.username : profile.first_name,
                metadata: { botUsername: profile.username, botFirstName: profile.first_name } as Prisma.InputJsonValue,
                capabilities: ["send_messages"] as Prisma.InputJsonValue,
                connectedAt: new Date(),
              },
            })
          : await tx.channelAccount.create({
              data: {
                tenantId: auth.tenantId,
                agentId: agent.id,
                provider,
                externalAccountId,
                displayName: profile.username ? "@" + profile.username : profile.first_name,
                status: "CONNECTED",
                capabilities: ["send_messages"] as Prisma.InputJsonValue,
                metadata: { botUsername: profile.username, botFirstName: profile.first_name } as Prisma.InputJsonValue,
                connectedAt: new Date(),
              },
            });
        await tx.encryptedCredential.upsert({
          where: { channelAccountId: saved.id },
          create: {
            channelAccountId: saved.id,
            accessTokenCipher,
            secretCipher,
            encryptionKeyId: process.env.TOKEN_ENCRYPTION_KEY_ID || "local-v1",
            scopes: [],
          },
          update: {
            accessTokenCipher,
            secretCipher,
            encryptionKeyId: process.env.TOKEN_ENCRYPTION_KEY_ID || "local-v1",
            expiresAt: null,
            scopes: [],
          },
        });
        await tx.auditLog.create({
          data: {
            tenantId: auth.tenantId, agentId: agent.id,
            action: "channel_account.connected", resourceType: "channel_account",
            resourceId: saved.id,
            metadata: { provider: "telegram", botId: externalAccountId, botUsername: profile.username } as Prisma.InputJsonValue,
          },
        });
        return saved;
      });
      try {
        await quotaGate?.("webhook.set", { tenant: auth.tenantId, account: externalAccountId });
        await setTelegramWebhook({
          token: parsed.data.botToken,
          url: apiBaseUrl.replace(/\/$/, "") + "/api/v1/webhooks/telegram/" + externalAccountId,
          secretToken: webhookSecret,
        }, fetcher);
      } catch (error) {
        await prisma.$transaction(async (tx) => {
          await tx.$queryRawUnsafe("SELECT pg_advisory_xact_lock(hashtext($1))", lockKey);
          const currentCredential = await tx.encryptedCredential.findUnique({
            where: { channelAccountId: account.id },
            select: { accessTokenCipher: true, secretCipher: true },
          });
          const isCurrentAttempt =
            currentCredential?.accessTokenCipher !== null &&
            currentCredential?.accessTokenCipher !== undefined &&
            currentCredential?.secretCipher !== null &&
            currentCredential?.secretCipher !== undefined &&
            Buffer.from(currentCredential.accessTokenCipher).equals(Buffer.from(accessTokenCipher)) &&
            Buffer.from(currentCredential.secretCipher).equals(Buffer.from(secretCipher));
          const retryableRegistrationFailure =
            error instanceof ProviderRateLimitError || error instanceof ProviderQuotaUnavailableError;
          if (isCurrentAttempt && retryableRegistrationFailure) {
            // Provider throttles and quota-service outages are transient: retain credentials so the user can retry.
            await tx.channelAccount.updateMany({
              where: { id: account.id, tenantId: auth.tenantId, status: "CONNECTED" },
              data: { status: "PENDING" },
            });
          } else if (isCurrentAttempt) {
            await tx.channelAccount.updateMany({
              where: { id: account.id, tenantId: auth.tenantId, status: "CONNECTED" },
              data: { status: "DISCONNECTED" },
            });
            await tx.encryptedCredential.deleteMany({
              where: { channelAccountId: account.id },
            });
          }
          await tx.auditLog.create({
            data: {
              tenantId: auth.tenantId,
              agentId: agent.id,
              action: "channel_account.connection_failed",
              resourceType: "channel_account",
              resourceId: account.id,
              metadata: {
                provider: "telegram",
                reason: error instanceof ProviderRateLimitError
                  ? "webhook_registration_rate_limited"
                  : error instanceof ProviderQuotaUnavailableError
                    ? "webhook_quota_unavailable"
                    : "webhook_registration_failed",
                cleanupApplied: isCurrentAttempt && !retryableRegistrationFailure,
              } as Prisma.InputJsonValue,
            },
          });
        });
        if (error instanceof ProviderRateLimitError) {
          if (error.retryAfterMs !== undefined) response.setHeader("Retry-After", String(Math.max(0, Math.ceil(error.retryAfterMs / 1000))));
          response.status(429).json({ error: "Telegram is rate limiting webhook registration. Please retry later." });
          return;
        }
        if (error instanceof ProviderQuotaUnavailableError) {
          response.status(503).json({ error: "Telegram quota verification is temporarily unavailable. Please retry later." });
          return;
        }
        response.status(503).json({ error: "Could not register the Telegram webhook. Check the public HTTPS API URL and try again." });
        return;
      }
      response.status(201).json({
        account: { id: account.id, provider: "telegram", displayName: account.displayName, status: account.status },
        bot: { id: profile.id, username: profile.username, firstName: profile.first_name },
      });
    } catch (error) {
      const isCapacityError = error instanceof ProviderAccountCapacityError;
      if (isCapacityError) { response.status(409).json({ error: "Telegram account capacity reached." }); return; }
      if (typeof error === "object" && error !== null && "code" in error && error.code === "P2002") {
        response.status(409).json({ error: "This Telegram bot is already connected" }); return;
      }
      response.status(503).json({ error: "Could not save Telegram bot connection" });
    }
  });
  return router;
}
