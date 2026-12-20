import { createHash } from "node:crypto";
import { ProviderRateLimitError } from "./http-response.js";
import { ProviderQuotaUnavailableError } from "../security/provider-quota.js";
import { Router, type Request, type Response, type RequestHandler } from "express";
import { Prisma, PrismaClient, Provider } from "@prisma/client";
import { configuredProviderAccountMaximum, evaluateAccountCapacity, ProviderAccountCapacityError } from "../channels/capacity.js";
import { decryptSecret, decodeActiveEncryptionKey, decodeEncryptionKeyring, encryptSecret } from "../security/token-crypto.js";
import {
  buildGoogleAuthorizationUrl,
  buildMicrosoftAuthorizationUrl,
  createOAuthState,
  createPkcePair,
  exchangeGoogleCode,
  exchangeMicrosoftCode,
  fetchEmailOAuthProfile,
  ProviderAuthorizationError,
  verifyOAuthState,
} from "./oauth.js";

function stateSecret(): string {
  const secret = process.env.OAUTH_STATE_SECRET;
  if (!secret || secret.length < 32) throw new Error("OAUTH_STATE_SECRET must contain at least 32 characters");
  return secret;
}
function keyId(): string {
  return process.env.TOKEN_ENCRYPTION_KEY_ID || "local-v1";
}
function seal(value: string) {
  const encrypted = encryptSecret(value, decodeActiveEncryptionKey(), keyId());
  return new Uint8Array(Buffer.from(JSON.stringify(encrypted), "utf8"));
}
function unseal(value: Uint8Array): string {
  const encrypted = JSON.parse(Buffer.from(value).toString("utf8"));
  return decryptSecret(encrypted, decodeEncryptionKeyring());
}
function hashState(state: string): string {
  return createHash("sha256").update(state).digest("hex");
}

export type EmailOAuthQuotaGate = (provider: "gmail" | "microsoft_graph", operation: "oauth.token.exchange" | "profile.verify", identity: { tenant: string; account: string }) => Promise<void>;

export function createEmailOAuthRouter(prisma: PrismaClient, requireAuth: RequestHandler, quotaGate?: EmailOAuthQuotaGate): Router {
  const router = Router();

  router.post("/agents/:agentId/providers/:providerId/connect", requireAuth, async (request, response) => {
    const auth = request.auth;
    if (!auth) {
      response.status(401).json({ error: "Authentication required" });
      return;
    }
    const providerId = String(request.params.providerId);
    if (providerId !== "gmail" && providerId !== "outlook") {
      response.status(400).json({ error: "OAuth connection is currently available for Gmail and Outlook only" });
      return;
    }
    const agent = await prisma.agent.findFirst({
      where: { id: request.params.agentId, tenantId: auth.tenantId },
      select: { id: true },
    });
    if (!agent) {
      response.status(404).json({ error: "Agent not found" });
      return;
    }
    const providerEnum = providerId.toUpperCase() as Provider;
    const currentCount = await prisma.channelAccount.count({
      where: { tenantId: auth.tenantId, agentId: agent.id, provider: providerEnum, status: { not: "DISCONNECTED" } },
    });
    const maximum = configuredProviderAccountMaximum();
    const capacity = evaluateAccountCapacity({
      providerId,
      currentCount,
      requestedCount: 1,
      configuredMaximum: maximum,
    });
    if (!capacity?.allowed) {
      response.status(409).json({ error: "Provider account capacity reached", capacity });
      return;
    }

    try {
      const pkce = createPkcePair();
      const { state } = createOAuthState({ tenantId: auth.tenantId, agentId: agent.id }, stateSecret());
      await prisma.oAuthAttempt.create({
        data: {
          tenantId: auth.tenantId,
          agentId: agent.id,
          provider: providerEnum,
          stateHash: hashState(state),
          codeVerifierCipher: seal(pkce.verifier),
          expiresAt: new Date(Date.now() + 10 * 60 * 1000),
        },
      });
      const authorizationUrl = providerId === "gmail"
        ? buildGoogleAuthorizationUrl({ state, codeChallenge: pkce.challenge })
        : buildMicrosoftAuthorizationUrl({ state, codeChallenge: pkce.challenge });
      response.json({ provider: providerId, authorizationUrl, expiresInSeconds: 600 });
    } catch (error) {
      response.status(503).json({
        error: "OAuth provider configuration is incomplete. Contact the workspace administrator.",
      });
    }
  });

  async function callback(providerId: "gmail" | "outlook", request: Request, response: Response) {
    const state = typeof request.query.state === "string" ? request.query.state : "";
    const code = typeof request.query.code === "string" ? request.query.code : "";
    if (!state || !code) {
      response.status(400).json({ error: "OAuth callback is missing state or authorization code" });
      return;
    }
    try {
      const payload = verifyOAuthState(state, stateSecret());
      const providerEnum = providerId.toUpperCase() as Provider;
      const attempt = await prisma.oAuthAttempt.findFirst({
        where: {
          stateHash: hashState(state),
          tenantId: payload.tenantId,
          agentId: payload.agentId,
          provider: providerEnum,
          expiresAt: { gt: new Date() },
          OR: [
            { usedAt: null },
            { usedAt: { not: null }, accessTokenCipher: { not: null } },
          ],
        },
      });
      if (!attempt) {
        response.status(400).json({ error: "OAuth attempt is invalid, expired, or already used" });
        return;
      }
      let tokens: { access_token: string; refresh_token?: string; expires_in?: number; scope?: string };
      if (attempt.accessTokenCipher) {
        tokens = {
          access_token: unseal(attempt.accessTokenCipher),
          ...(attempt.refreshTokenCipher ? { refresh_token: unseal(attempt.refreshTokenCipher) } : {}),
          ...(attempt.tokenExpiresAt ? { expires_in: Math.max(0, Math.floor((attempt.tokenExpiresAt.getTime() - Date.now()) / 1000)) } : {}),
          scope: (attempt.tokenScopes ?? []).join(" "),
        };
      } else {
        const verifier = unseal(attempt.codeVerifierCipher);
        const claimed = await prisma.oAuthAttempt.updateMany({
          where: { id: attempt.id, usedAt: null, expiresAt: { gt: new Date() } },
          data: { usedAt: new Date() },
        });
        if (claimed.count !== 1) {
          response.status(409).json({ error: "OAuth callback has already been processed" });
          return;
        }
        try {
          await quotaGate?.(providerId === "gmail" ? "gmail" : "microsoft_graph", "oauth.token.exchange", {
            tenant: payload.tenantId,
            // The mailbox identity is not known until profile lookup. Use a stable
            // tenant/provider setup bucket rather than the unique OAuth state hash,
            // which would let every new attempt bypass account-scoped aggregation.
            account: `oauth-setup:${providerId}`,
          });
        } catch (error) {
          // The quota gate runs before provider I/O. Release the one-time claim
          // so a transient denial/outage does not burn a still-valid OAuth code.
          await prisma.oAuthAttempt.updateMany({
            where: { id: attempt.id, usedAt: { not: null }, accessTokenCipher: null },
            data: { usedAt: null },
          });
          if (error instanceof ProviderRateLimitError) {
            if (error.retryAfterMs !== undefined) response.setHeader("Retry-After", String(Math.ceil(error.retryAfterMs / 1000)));
            response.status(429).json({ error: "Configured OAuth quota denied token exchange before provider I/O. Retry this callback." });
            return;
          }
          if (error instanceof ProviderQuotaUnavailableError) {
            response.status(503).json({ error: "OAuth quota service is unavailable. Retry this callback; no token exchange was attempted." });
            return;
          }
          throw error;
        }
        tokens = providerId === "gmail"
          ? await exchangeGoogleCode({ code, codeVerifier: verifier })
          : await exchangeMicrosoftCode({ code, codeVerifier: verifier });
        const savedTokens = await prisma.oAuthAttempt.updateMany({
          where: { id: attempt.id, usedAt: { not: null }, accessTokenCipher: null },
          data: {
            accessTokenCipher: seal(tokens.access_token),
            refreshTokenCipher: tokens.refresh_token ? seal(tokens.refresh_token) : null,
            tokenExpiresAt: tokens.expires_in ? new Date(Date.now() + tokens.expires_in * 1000) : null,
            tokenScopes: (tokens.scope ?? "").split(" ").filter(Boolean),
          },
        });
        if (savedTokens.count !== 1) throw new Error("Could not persist OAuth tokens for mailbox profile lookup");
      }

      let profile: {
        emailAddress?: string; id?: string; displayName?: string; mail?: string; userPrincipalName?: string;
      };
      try {
        await quotaGate?.(providerId === "gmail" ? "gmail" : "microsoft_graph", "profile.verify", {
          tenant: payload.tenantId,
          // Profile verification happens before the mailbox identity is available.
          // Keep it in the same stable tenant/provider setup bucket.
          account: `oauth-setup:${providerId}`,
        });
        profile = await fetchEmailOAuthProfile(providerId, tokens.access_token) as {
          emailAddress?: string; id?: string; displayName?: string; mail?: string; userPrincipalName?: string;
        };
      } catch (error) {
        if (error instanceof ProviderRateLimitError) {
          if (error.retryAfterMs !== undefined) response.setHeader("Retry-After", String(Math.ceil(error.retryAfterMs / 1000)));
          response.status(429).json({ error: "Mailbox profile lookup was rate limited. Retry this callback; saved tokens will be reused." });
          return;
        }
        if (error instanceof ProviderAuthorizationError) {
          await prisma.oAuthAttempt.updateMany({
            where: { id: attempt.id, accessTokenCipher: { not: null } },
            data: { accessTokenCipher: null, refreshTokenCipher: null, tokenExpiresAt: null, tokenScopes: [] },
          });
          const appUrl = new URL("/", process.env.APP_BASE_URL || "http://localhost:5173");
          appUrl.searchParams.set("error", "Mailbox authorization was rejected. Reconnect the mailbox and grant the requested permissions.");
          response.redirect(303, appUrl.toString());
          return;
        }
        response.status(503).json({ error: "Mailbox profile lookup failed temporarily. Retry this callback; saved tokens will be reused." });
        return;
      }
      const externalAccountId = providerId === "gmail" ? profile.emailAddress : profile.id;
      const emailAddress = providerId === "gmail" ? profile.emailAddress : (profile.mail ?? profile.userPrincipalName);
      if (!externalAccountId || !emailAddress) throw new Error("Provider profile did not include a mailbox identity");

      const existing = await prisma.channelAccount.findUnique({
        where: { provider_externalAccountId: { provider: providerEnum, externalAccountId } },
        select: { id: true, tenantId: true, agentId: true, status: true },
      });
      if (existing && (existing.tenantId !== payload.tenantId || existing.agentId !== payload.agentId)) {
        response.status(409).json({ error: "This mailbox is already connected to another agent" });
        return;
      }

      const account = await prisma.$transaction(async (tx) => {
        const lockKey = payload.tenantId + ":" + payload.agentId + ":" + providerId;
        await tx.$queryRawUnsafe("SELECT pg_advisory_xact_lock(hashtext($1))", lockKey);
        const currentAccount = await tx.channelAccount.findUnique({
          where: { provider_externalAccountId: { provider: providerEnum, externalAccountId } },
          select: { id: true, tenantId: true, agentId: true, status: true },
        });
        if (currentAccount && (currentAccount.tenantId !== payload.tenantId || currentAccount.agentId !== payload.agentId)) {
          throw new Error("This mailbox is already connected to another agent");
        }
        if (!currentAccount || currentAccount.status === "DISCONNECTED") {
          const activeCount = await tx.channelAccount.count({
            where: {
              tenantId: payload.tenantId,
              agentId: payload.agentId,
              provider: providerEnum,
              status: { not: "DISCONNECTED" },
            },
          });
          const maximum = configuredProviderAccountMaximum();
          const capacity = evaluateAccountCapacity({ providerId, currentCount: activeCount, requestedCount: 1, configuredMaximum: maximum });
          if (!capacity?.allowed) throw new ProviderAccountCapacityError();
        }
        const saved = currentAccount
          ? await tx.channelAccount.update({
              where: { id: currentAccount.id },
              data: {
                status: "CONNECTED",
                emailAddress,
                displayName: profile.displayName ?? emailAddress,
                connectedAt: new Date(),
              },
            })
          : await tx.channelAccount.create({
              data: {
                tenantId: payload.tenantId,
                agentId: payload.agentId,
                provider: providerEnum,
                externalAccountId,
                emailAddress,
                displayName: profile.displayName ?? emailAddress,
                status: "CONNECTED",
                connectedAt: new Date(),
              },
            });
        const existingCredential = await tx.encryptedCredential.findUnique({
          where: { channelAccountId: saved.id },
        });
        await tx.encryptedCredential.upsert({
          where: { channelAccountId: saved.id },
          create: {
            channelAccountId: saved.id,
            accessTokenCipher: seal(tokens.access_token),
            refreshTokenCipher: tokens.refresh_token ? seal(tokens.refresh_token) : null,
            encryptionKeyId: keyId(),
            expiresAt: tokens.expires_in ? new Date(Date.now() + tokens.expires_in * 1000) : null,
            scopes: (tokens.scope ?? "").split(" ").filter(Boolean),
          },
          update: {
            accessTokenCipher: seal(tokens.access_token),
            refreshTokenCipher: tokens.refresh_token ? seal(tokens.refresh_token) : existingCredential?.refreshTokenCipher,
            encryptionKeyId: keyId(),
            expiresAt: tokens.expires_in ? new Date(Date.now() + tokens.expires_in * 1000) : null,
            scopes: (tokens.scope ?? "").split(" ").filter(Boolean),
          },
        });
        await tx.auditLog.create({
          data: {
            tenantId: payload.tenantId,
            agentId: payload.agentId,
            action: "channel_account.connected",
            resourceType: "channel_account",
            resourceId: saved.id,
            metadata: { provider: providerId, emailAddress } as Prisma.InputJsonValue,
          },
        });
        await tx.oAuthAttempt.updateMany({
          where: { id: attempt.id },
          data: { accessTokenCipher: null, refreshTokenCipher: null, tokenExpiresAt: null, tokenScopes: [] },
        });
        return saved;
      });
      const appUrl = new URL("/", process.env.APP_BASE_URL || "http://localhost:5173");
      appUrl.searchParams.set("connected", providerId);
      appUrl.searchParams.set("account", account.id);
      response.redirect(303, appUrl.toString());
    } catch (error) {
      if (error instanceof ProviderQuotaUnavailableError) {
        response.status(503).json({ error: "OAuth quota service is unavailable. Retry this callback; no token exchange was attempted." });
        return;
      }
      if (error instanceof ProviderRateLimitError) {
        if (error.retryAfterMs !== undefined) response.setHeader("Retry-After", String(Math.ceil(error.retryAfterMs / 1000)));
        response.status(429).json({ error: "The OAuth provider rate limited the token exchange. Start a new connection attempt before retrying." });
        return;
      }
      if (error instanceof ProviderAccountCapacityError) {
        const appUrl = new URL("/", process.env.APP_BASE_URL || "http://localhost:5173");
        appUrl.searchParams.set("error", "Provider account capacity reached.");
        response.redirect(303, appUrl.toString());
        return;
      }
      const appUrl = new URL("/", process.env.APP_BASE_URL || "http://localhost:5173");
      appUrl.searchParams.set("error", "Mailbox connection failed. Check provider configuration and try again.");
      response.redirect(303, appUrl.toString());
    }
  }

  router.get("/oauth/google/callback", (request, response) => void callback("gmail", request, response));
  router.get("/oauth/microsoft/callback", (request, response) => void callback("outlook", request, response));
  return router;
}
