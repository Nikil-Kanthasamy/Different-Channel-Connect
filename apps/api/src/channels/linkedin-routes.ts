import { createHash } from "node:crypto";
import { Router, type RequestHandler } from "express";
import { Prisma, PrismaClient, Provider } from "@prisma/client";
import { z } from "zod";
import { configuredProviderAccountMaximum, evaluateAccountCapacity, ProviderAccountCapacityError } from "./capacity.js";
import { buildLinkedInAuthorizationUrl, createLinkedInMemberPost, createLinkedInOrganizationPost, exchangeLinkedInCode, getLinkedInOAuthConfig, getLinkedInProfile, LinkedInApiError, refreshLinkedInToken, uploadLinkedInOrganizationImage } from "./linkedin-cloud.js";
import { createOAuthState, verifyOAuthState } from "../email/oauth.js";
import { decodeActiveEncryptionKey, decodeEncryptionKeyring, decryptSecret, encryptSecret } from "../security/token-crypto.js";
import { ProviderRateLimitError } from "../email/http-response.js";
import { ProviderQuotaUnavailableError } from "../security/provider-quota.js";
import type { ConnectedAccount } from "./adapter.js";
import type { MessagingQuotaGate } from "./messaging-registry.js";

const linkedinIdempotencyKeySchema = z.string().min(8).max(128);

export async function reserveLinkedInPost(
  prisma: PrismaClient,
  account: { id: string; tenantId: string; agentId: string },
  idempotencyKey: string,
): Promise<"reserved" | "sent" | "rate_limited" | "conflict" | "unavailable"> {
  const where = { channelAccountId_idempotencyKey: { channelAccountId: account.id, idempotencyKey } };
  try {
    const prior = await prisma.outboundDelivery.findUnique({ where });
    if (prior?.externalMessageId) return prior.status === "SENT" ? "sent" : "conflict";
    if (prior?.retryAfterAt && prior.retryAfterAt.getTime() > Date.now()) return "rate_limited";
    if (prior) {
      if (prior.status !== "FAILED") return "conflict";
      const claimed = await prisma.outboundDelivery.updateMany({
        where: {
          id: prior.id,
          status: "FAILED",
          OR: [{ retryAfterAt: null }, { retryAfterAt: { lte: new Date() } }],
        },
        data: { status: "PROCESSING", errorCode: null, externalMessageId: null, retryAfterAt: null },
      });
      return claimed.count === 1 ? "reserved" : "conflict";
    }
    await prisma.outboundDelivery.create({
      data: {
        tenantId: account.tenantId, agentId: account.agentId,
        channelAccountId: account.id, idempotencyKey, status: "PROCESSING",
      },
    });
    return "reserved";
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "P2002") return "conflict";
    return "unavailable";
  }
}

export async function markLinkedInPostOutcomeUnknown(
  prisma: PrismaClient,
  accountId: string,
  idempotencyKey: string,
): Promise<void> {
  await prisma.outboundDelivery.updateMany({
    where: { channelAccountId: accountId, idempotencyKey, status: "PROCESSING" },
    data: { errorCode: "PROVIDER_OUTCOME_UNKNOWN" },
  }).catch(() => undefined);
}

export async function markLinkedInPostRateLimited(
  prisma: PrismaClient,
  accountId: string,
  idempotencyKey: string,
  retryAfterMs: number | undefined,
): Promise<void> {
  const retryAfterAt = retryAfterMs === undefined ? null : new Date(Date.now() + retryAfterMs);
  await prisma.outboundDelivery.updateMany({
    where: { channelAccountId: accountId, idempotencyKey, status: "PROCESSING" },
    data: { status: "FAILED", errorCode: "PROVIDER_RATE_LIMITED", retryAfterAt },
  }).catch(() => undefined);
}

export async function markLinkedInPostAccepted(
  prisma: PrismaClient,
  accountId: string,
  idempotencyKey: string,
  postId: string,
): Promise<void> {
  const updated = await prisma.outboundDelivery.updateMany({
    where: { channelAccountId: accountId, idempotencyKey, status: "PROCESSING" },
    data: { status: "SENT", externalMessageId: postId, errorCode: null, statusUpdatedAt: new Date() },
  });
  if (updated.count !== 1) throw new Error("LinkedIn post was accepted but its delivery reservation could not be finalized");
}

function seal(token: string): Uint8Array<ArrayBuffer> {
  const value = encryptSecret(token, decodeActiveEncryptionKey(), process.env.TOKEN_ENCRYPTION_KEY_ID || "local-v1");
  const bytes = Buffer.from(JSON.stringify(value), "utf8");
  const output = new Uint8Array(new ArrayBuffer(bytes.length));
  output.set(bytes);
  return output;
}

function unseal(cipher: Uint8Array | null): string {
  if (!cipher) throw new Error("LinkedIn access token is not configured");
  return decryptSecret(JSON.parse(Buffer.from(cipher).toString("utf8")), decodeEncryptionKeyring());
}

export async function markLinkedInReconnectRequired(
  prisma: PrismaClient,
  account: { id: string; tenantId: string; agentId: string },
): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    const lockKey = account.tenantId + ":" + account.agentId + ":linkedin";
    await tx.$queryRawUnsafe("SELECT pg_advisory_xact_lock(hashtext($1))", lockKey);
    const updated = await tx.channelAccount.updateMany({
      where: {
        id: account.id,
        tenantId: account.tenantId,
        agentId: account.agentId,
        provider: Provider.LINKEDIN,
        status: "CONNECTED",
      },
      data: { status: "RECONNECT_REQUIRED" },
    });
    return updated.count === 1;
  });
}

function linkedInQuotaAccount(account: { id: string; tenantId: string; externalAccountId: string }): ConnectedAccount {
  return {
    provider: "linkedin",
    externalAccountId: account.externalAccountId,
    capabilities: ["publish_member_posts"],
    metadata: { channelAccountId: account.id, tenantId: account.tenantId },
  };
}

export function createLinkedInRouter(
  prisma: PrismaClient,
  requireAuth: RequestHandler,
  fetcher: typeof fetch = fetch,
  quotaGate?: MessagingQuotaGate,
): Router {
  const router = Router();

  router.post("/agents/:agentId/providers/linkedin/connect-token", requireAuth, async (request, response) => {
    const auth = request.auth;
    if (!auth) { response.status(401).json({ error: "Authentication required" }); return; }
    const parsed = z.object({ accessToken: z.string().trim().min(20).max(4096) }).safeParse(request.body);
    if (!parsed.success) { response.status(400).json({ error: "A LinkedIn OAuth access token is required" }); return; }
    const agent = await prisma.agent.findFirst({
      where: { id: String(request.params.agentId), tenantId: auth.tenantId },
      select: { id: true },
    });
    if (!agent) { response.status(404).json({ error: "Agent not found" }); return; }
    let profile;
    try {
      const tokenIdentity = createHash("sha256").update(parsed.data.accessToken).digest("hex");
      await quotaGate?.("linkedin", "profile.verify", linkedInQuotaAccount({
        id: tokenIdentity, tenantId: auth.tenantId, externalAccountId: tokenIdentity,
      }), tokenIdentity);
      profile = await getLinkedInProfile(parsed.data.accessToken, fetcher);
    } catch (error) {
      if (error instanceof ProviderRateLimitError) {
        if (error.retryAfterMs !== undefined) response.setHeader("Retry-After", String(Math.max(0, Math.ceil(error.retryAfterMs / 1000))));
        response.status(429).json({ error: "LinkedIn is rate limiting connection setup. Please retry later." });
        return;
      }
      if (error instanceof ProviderQuotaUnavailableError) {
        response.status(503).json({ error: "LinkedIn quota service is temporarily unavailable. Retry connection verification later." });
        return;
      }
      response.status(400).json({ error: "LinkedIn token verification failed. Check the access token and granted permissions." });
      return;
    }
    const provider = Provider.LINKEDIN;
    const existing = await prisma.channelAccount.findUnique({
      where: { provider_externalAccountId: { provider, externalAccountId: profile.id } },
      select: { id: true, tenantId: true, agentId: true, status: true },
    });
    if (existing && (existing.tenantId !== auth.tenantId || existing.agentId !== agent.id)) {
      response.status(409).json({ error: "This LinkedIn member is already connected to another agent" });
      return;
    }
    try {
      const saved = await prisma.$transaction(async (tx) => {
        const lockKey = auth.tenantId + ":" + agent.id + ":linkedin";
        await tx.$queryRawUnsafe("SELECT pg_advisory_xact_lock(hashtext($1))", lockKey);
        const currentAccount = existing ? await tx.channelAccount.findUnique({ where: { id: existing.id }, select: { status: true } }) : null;
        if (!currentAccount || currentAccount.status === "DISCONNECTED") {
          const count = await tx.channelAccount.count({
            where: { tenantId: auth.tenantId, agentId: agent.id, provider, status: { not: "DISCONNECTED" } },
          });
          const capacity = evaluateAccountCapacity({
            providerId: "linkedin", currentCount: count, requestedCount: 1,
            configuredMaximum: configuredProviderAccountMaximum(),
          });
          if (!capacity?.allowed) throw new ProviderAccountCapacityError();
        }
        const account = existing
          ? await tx.channelAccount.update({
              where: { id: existing.id },
              data: {
                status: "CONNECTED",
                displayName: profile.name ?? profile.email ?? profile.id,
                emailAddress: profile.email,
                metadata: { authType: "linkedin_member_oauth", postCapability: "w_member_social" } as Prisma.InputJsonValue,
                capabilities: ["publish_member_posts"] as Prisma.InputJsonValue,
                connectedAt: new Date(),
              },
            })
          : await tx.channelAccount.create({
              data: {
                tenantId: auth.tenantId, agentId: agent.id, provider,
                externalAccountId: profile.id,
                displayName: profile.name ?? profile.email ?? profile.id,
                emailAddress: profile.email,
                status: "CONNECTED",
                metadata: { authType: "linkedin_member_oauth", postCapability: "w_member_social" } as Prisma.InputJsonValue,
                capabilities: ["publish_member_posts"] as Prisma.InputJsonValue,
                connectedAt: new Date(),
              },
            });
        await tx.encryptedCredential.upsert({
          where: { channelAccountId: account.id },
          create: {
            channelAccountId: account.id,
            accessTokenCipher: seal(parsed.data.accessToken),
            encryptionKeyId: process.env.TOKEN_ENCRYPTION_KEY_ID || "local-v1",
            scopes: ["openid", "profile", "email", "w_member_social"],
          },
          update: {
            accessTokenCipher: seal(parsed.data.accessToken),
            encryptionKeyId: process.env.TOKEN_ENCRYPTION_KEY_ID || "local-v1",
            expiresAt: null,
            scopes: ["openid", "profile", "email", "w_member_social"],
          },
        });
        await tx.auditLog.create({
          data: {
            tenantId: auth.tenantId, agentId: agent.id, action: "channel.connected",
            resourceType: "channel_account", resourceId: account.id,
            metadata: { provider: "linkedin", authType: "linkedin_member_oauth" },
          },
        });
        return account;
      });
      response.status(201).json({ account: { id: saved.id, provider: "linkedin", externalAccountId: profile.id, displayName: saved.displayName } });
    } catch (error) {
      const isCapacityError = error instanceof ProviderAccountCapacityError;
      response.status(isCapacityError ? 409 : 503).json({ error: isCapacityError ? "LinkedIn account capacity reached." : "Could not save LinkedIn account connection." });
    }
  });


  router.post("/agents/:agentId/providers/linkedin/connect", requireAuth, async (request, response) => {
    const auth = request.auth;
    if (!auth) { response.status(401).json({ error: "Authentication required" }); return; }
    const agent = await prisma.agent.findFirst({
      where: { id: String(request.params.agentId), tenantId: auth.tenantId },
      select: { id: true },
    });
    if (!agent) { response.status(404).json({ error: "Agent not found" }); return; }
    const config = getLinkedInOAuthConfig();
    const stateSecret = process.env.OAUTH_STATE_SECRET;
    if (!config || !stateSecret || stateSecret.length < 32) {
      response.status(503).json({ error: "LinkedIn OAuth configuration is incomplete" });
      return;
    }
    const provider = Provider.LINKEDIN;
    try {
      const { state } = createOAuthState({ tenantId: auth.tenantId, agentId: agent.id }, stateSecret);
      await prisma.oAuthAttempt.create({
        data: {
          tenantId: auth.tenantId, agentId: agent.id, provider,
          stateHash: createHash("sha256").update(state).digest("hex"),
          // The shared OAuthAttempt model requires this field. LinkedIn's confidential
          // web-app flow uses client_secret; PKCE is documented for native loopback apps.
          codeVerifierCipher: seal("linkedin-standard-web-oauth"),
          expiresAt: new Date(Date.now() + 10 * 60 * 1000),
        },
      });
      response.json({ provider: "linkedin", authorizationUrl: buildLinkedInAuthorizationUrl({ state }) });
    } catch (error) {
      response.status(503).json({ error: "LinkedIn OAuth is not configured correctly. Contact the workspace administrator." });
    }
  });

  router.get("/oauth/linkedin/callback", async (request, response) => {
    const appUrl = new URL("/", process.env.APP_BASE_URL || "http://localhost:5173");
    const state = typeof request.query.state === "string" ? request.query.state : "";
    const code = typeof request.query.code === "string" ? request.query.code : "";
    if (typeof request.query.error === "string") {
      appUrl.searchParams.set("error", "LinkedIn authorization was cancelled or denied.");
      response.redirect(303, appUrl.toString());
      return;
    }
    if (!state || !code) {
      appUrl.searchParams.set("error", "LinkedIn authorization callback was incomplete. Please try connecting again.");
      response.redirect(303, appUrl.toString());
      return;
    }
    try {
      const secret = process.env.OAUTH_STATE_SECRET;
      if (!secret) throw new Error("OAuth state signing secret is not configured");
      const payload = verifyOAuthState(state, secret);
      const stateHash = createHash("sha256").update(state).digest("hex");
      const attempt = await prisma.oAuthAttempt.findFirst({
        where: {
          stateHash, tenantId: payload.tenantId, agentId: payload.agentId,
          provider: Provider.LINKEDIN, usedAt: null, expiresAt: { gt: new Date() },
        },
      });
      if (!attempt) {
        appUrl.searchParams.set("error", "This LinkedIn sign-in link is invalid or expired. Please try connecting again.");
        response.redirect(303, appUrl.toString());
        return;
      }
      const claimed = await prisma.oAuthAttempt.updateMany({
        where: { id: attempt.id, usedAt: null, expiresAt: { gt: new Date() } },
        data: { usedAt: new Date() },
      });
      if (claimed.count !== 1) {
        appUrl.searchParams.set("error", "This LinkedIn sign-in link has already been used. Please start a new connection.");
        response.redirect(303, appUrl.toString());
        return;
      }
      await quotaGate?.("linkedin", "oauth.token.exchange", linkedInQuotaAccount({
        id: stateHash, tenantId: payload.tenantId, externalAccountId: stateHash,
      }), stateHash);
      const tokens = await exchangeLinkedInCode({ code, fetcher });
      const tokenIdentity = createHash("sha256").update(tokens.access_token).digest("hex");
      await quotaGate?.("linkedin", "profile.verify", linkedInQuotaAccount({
        id: tokenIdentity, tenantId: payload.tenantId, externalAccountId: tokenIdentity,
      }), tokenIdentity);
      const profile = await getLinkedInProfile(tokens.access_token, fetcher);
      const grantedScopes = (tokens.scope ?? "openid profile email w_member_social").split(" ").filter(Boolean);
      const organizationPublishingGranted = grantedScopes.includes("w_organization_social");
      const accountCapabilities = [
        "publish_member_posts",
        ...(organizationPublishingGranted ? ["publish_organization_posts", "upload_organization_media"] : []),
      ];
      const existing = await prisma.channelAccount.findUnique({
        where: { provider_externalAccountId: { provider: Provider.LINKEDIN, externalAccountId: profile.id } },
        select: { id: true, tenantId: true, agentId: true, status: true },
      });
      if (existing && (existing.tenantId !== payload.tenantId || existing.agentId !== payload.agentId)) {
        appUrl.searchParams.set("error", "This LinkedIn member is already connected to another agent.");
        response.redirect(303, appUrl.toString());
        return;
      }
      const account = await prisma.$transaction(async (tx) => {
        const lockKey = payload.tenantId + ":" + payload.agentId + ":linkedin";
        await tx.$queryRawUnsafe("SELECT pg_advisory_xact_lock(hashtext($1))", lockKey);
        const currentAccount = existing ? await tx.channelAccount.findUnique({ where: { id: existing.id }, select: { status: true } }) : null;
        if (!currentAccount || currentAccount.status === "DISCONNECTED") {
          const activeCount = await tx.channelAccount.count({
            where: { tenantId: payload.tenantId, agentId: payload.agentId, provider: Provider.LINKEDIN, status: { not: "DISCONNECTED" } },
          });
          const capacity = evaluateAccountCapacity({
            providerId: "linkedin",
            currentCount: activeCount,
            requestedCount: 1,
            configuredMaximum: configuredProviderAccountMaximum(),
          });
          if (!capacity?.allowed) {
            throw new ProviderAccountCapacityError();
          }
        }
        const saved = existing
          ? await tx.channelAccount.update({
              where: { id: existing.id },
              data: {
                status: "CONNECTED",
                displayName: profile.name ?? profile.email ?? profile.id,
                emailAddress: profile.email,
                metadata: { authType: "linkedin_member_oauth", postCapability: "w_member_social", ...(organizationPublishingGranted ? { organizationPostCapability: "w_organization_social" } : {}) } as Prisma.InputJsonValue,
                capabilities: accountCapabilities as Prisma.InputJsonValue,
                connectedAt: new Date(),
              },
            })
          : await tx.channelAccount.create({
              data: {
                tenantId: payload.tenantId, agentId: payload.agentId, provider: Provider.LINKEDIN,
                externalAccountId: profile.id,
                displayName: profile.name ?? profile.email ?? profile.id,
                emailAddress: profile.email, status: "CONNECTED",
                metadata: { authType: "linkedin_member_oauth", postCapability: "w_member_social", ...(organizationPublishingGranted ? { organizationPostCapability: "w_organization_social" } : {}) } as Prisma.InputJsonValue,
                capabilities: accountCapabilities as Prisma.InputJsonValue,
                connectedAt: new Date(),
              },
            });
        const previousCredential = await tx.encryptedCredential.findUnique({
          where: { channelAccountId: saved.id },
          select: { refreshTokenCipher: true },
        });
        await tx.encryptedCredential.upsert({
          where: { channelAccountId: saved.id },
          create: {
            channelAccountId: saved.id, accessTokenCipher: seal(tokens.access_token),
            refreshTokenCipher: tokens.refresh_token ? seal(tokens.refresh_token) : null,
            encryptionKeyId: process.env.TOKEN_ENCRYPTION_KEY_ID || "local-v1",
            expiresAt: tokens.expires_in ? new Date(Date.now() + tokens.expires_in * 1000) : null,
            scopes: grantedScopes,
          },
          update: {
            accessTokenCipher: seal(tokens.access_token),
            refreshTokenCipher: tokens.refresh_token ? seal(tokens.refresh_token) : previousCredential?.refreshTokenCipher ?? null,
            encryptionKeyId: process.env.TOKEN_ENCRYPTION_KEY_ID || "local-v1",
            expiresAt: tokens.expires_in ? new Date(Date.now() + tokens.expires_in * 1000) : null,
            scopes: grantedScopes,
          },
        });
        await tx.auditLog.create({
          data: {
            tenantId: payload.tenantId, agentId: payload.agentId, action: "channel.connected",
            resourceType: "channel_account", resourceId: saved.id,
            metadata: { provider: "linkedin", authType: "linkedin_member_oauth" },
          },
        });
        return saved;
      });
      appUrl.searchParams.set("connected", "linkedin");
      appUrl.searchParams.set("account", account.id);
      response.redirect(303, appUrl.toString());
    } catch (error) {
      appUrl.searchParams.set("error", error instanceof ProviderAccountCapacityError
        ? "LinkedIn account capacity reached."
        : error instanceof ProviderRateLimitError
          ? "LinkedIn is rate limiting connection verification. Please retry later."
          : error instanceof ProviderQuotaUnavailableError
            ? "LinkedIn connection verification is temporarily unavailable. Please retry later."
            : "LinkedIn connection failed. Check app permissions and OAuth configuration.");
      response.redirect(303, appUrl.toString());
    }
  });

  router.post("/agents/:agentId/channels/:accountId/linkedin/posts", requireAuth, async (request, response) => {
    const auth = request.auth;
    if (!auth) { response.status(401).json({ error: "Authentication required" }); return; }
    const parsed = z.object({ text: z.string().trim().min(1).max(3000), idempotencyKey: linkedinIdempotencyKeySchema }).safeParse(request.body);
    if (!parsed.success) { response.status(400).json({ error: "Post text must contain 1–3000 characters and idempotencyKey must contain 8–128 characters" }); return; }
    const account = await prisma.channelAccount.findFirst({
      where: {
        id: String(request.params.accountId), agentId: String(request.params.agentId),
        tenantId: auth.tenantId, provider: Provider.LINKEDIN, status: "CONNECTED",
      },
      include: { credential: true },
    });
    if (!account) { response.status(404).json({ error: "Connected LinkedIn account not found" }); return; }
    let accessToken: string;
    try {
      const expiresAt = account.credential?.expiresAt?.getTime() ?? 0;
      if (!expiresAt || expiresAt > Date.now() + 60_000) {
        accessToken = unseal(account.credential?.accessTokenCipher ?? null);
      } else {
        accessToken = await prisma.$transaction(async (tx) => {
          await tx.$queryRawUnsafe("SELECT pg_advisory_xact_lock(hashtext($1))", "linkedin-refresh:" + account.id);
          const latest = await tx.encryptedCredential.findUnique({
            where: { channelAccountId: account.id },
          });
          const latestExpiry = latest?.expiresAt?.getTime() ?? 0;
          if (latestExpiry > Date.now() + 60_000) return unseal(latest?.accessTokenCipher ?? null);
          if (!latest?.refreshTokenCipher) throw new Error("LinkedIn refresh token is unavailable");
          const tokens = await refreshLinkedInToken({
            refreshToken: unseal(latest.refreshTokenCipher),
            fetcher,
          });
          await tx.encryptedCredential.update({
            where: { channelAccountId: account.id },
            data: {
              accessTokenCipher: seal(tokens.access_token),
              refreshTokenCipher: tokens.refresh_token ? seal(tokens.refresh_token) : latest.refreshTokenCipher,
              encryptionKeyId: process.env.TOKEN_ENCRYPTION_KEY_ID || "local-v1",
              expiresAt: tokens.expires_in ? new Date(Date.now() + tokens.expires_in * 1000) : null,
              scopes: tokens.scope ? tokens.scope.split(" ").filter(Boolean) : latest.scopes,
            },
          });
          return tokens.access_token;
        }, { timeout: 20_000, maxWait: 5_000 });
      }
    } catch (error) {
      if (error instanceof LinkedInApiError && ![400, 401, 403].includes(error.status)) {
        if (error.status === 429 && error.retryAfterMs !== undefined) response.setHeader("Retry-After", String(Math.max(0, Math.ceil(error.retryAfterMs / 1000))));
        response.status(error.status === 429 ? 429 : 502).json({ error: error.status === 429 ? "LinkedIn is rate limiting requests. Please retry later." : "LinkedIn token refresh failed temporarily. Please retry." });
        return;
      }
      if (!(error instanceof LinkedInApiError) &&
        !(error instanceof Error && error.message.includes("LinkedIn refresh token is unavailable"))) {
        response.status(502).json({ error: "LinkedIn token refresh failed temporarily. Please retry." });
        return;
      }
      await markLinkedInReconnectRequired(prisma, {
          id: account.id, tenantId: account.tenantId, agentId: account.agentId,
        });
      response.status(409).json({ error: "LinkedIn access token expired or could not be refreshed. Reconnect the member account to continue publishing." });
      return;
    }
    const version = process.env.LINKEDIN_API_VERSION || "";
    if (!/^[0-9]{6}$/.test(version)) { response.status(503).json({ error: "LinkedIn publishing is not configured correctly." }); return; }
    const reservation = await reserveLinkedInPost(prisma, account, parsed.data.idempotencyKey);
    if (reservation === "sent") {
      const prior = await prisma.outboundDelivery.findUnique({
        where: { channelAccountId_idempotencyKey: { channelAccountId: account.id, idempotencyKey: parsed.data.idempotencyKey } },
        select: { externalMessageId: true },
      });
      response.json({ postId: prior?.externalMessageId, duplicate: true });
      return;
    }
    if (reservation === "rate_limited") {
      const prior = await prisma.outboundDelivery.findUnique({
        where: { channelAccountId_idempotencyKey: { channelAccountId: account.id, idempotencyKey: parsed.data.idempotencyKey } },
        select: { retryAfterAt: true },
      });
      const retryAfterSeconds = prior?.retryAfterAt
        ? Math.max(1, Math.ceil((prior.retryAfterAt.getTime() - Date.now()) / 1000))
        : 1;
      response.setHeader("Retry-After", String(retryAfterSeconds));
      response.status(429).json({ error: "LinkedIn requested a delay before retrying this post." });
      return;
    }
    if (reservation === "conflict") { response.status(409).json({ error: "This LinkedIn post request is already processing or has an unknown provider outcome; do not retry with this key." }); return; }
    if (reservation === "unavailable") { response.status(503).json({ error: "Could not reserve LinkedIn post delivery." }); return; }
    try {
      await quotaGate?.("linkedin", "posts.member.create", linkedInQuotaAccount(account), account.externalAccountId);
    } catch (error) {
      if (error instanceof ProviderRateLimitError) {
        await markLinkedInPostRateLimited(prisma, account.id, parsed.data.idempotencyKey, error.retryAfterMs);
        if (error.retryAfterMs !== undefined) response.setHeader("Retry-After", String(Math.max(1, Math.ceil(error.retryAfterMs / 1000))));
        response.status(429).json({ error: "LinkedIn publishing quota reached. Please retry later." });
      } else {
        await prisma.outboundDelivery.updateMany({
          where: { channelAccountId: account.id, idempotencyKey: parsed.data.idempotencyKey, status: "PROCESSING" },
          data: { status: "FAILED", errorCode: "QUOTA_SERVICE_UNAVAILABLE" },
        }).catch(() => undefined);
        response.status(503).json({ error: "LinkedIn quota service is unavailable." });
      }
      return;
    }
    try {
      const result = await createLinkedInMemberPost({
        accessToken,
        memberId: account.externalAccountId,
        text: parsed.data.text,
        version,
      }, fetcher);
      await markLinkedInPostAccepted(prisma, account.id, parsed.data.idempotencyKey, result.postId);
      await prisma.auditLog.create({
        data: {
          tenantId: auth.tenantId, agentId: account.agentId, action: "linkedin.member_post.published",
          resourceType: "channel_account", resourceId: account.id,
          metadata: { postId: result.postId },
        },
      }).catch(() => { console.error("LinkedIn post was published but audit log persistence failed"); });
      response.status(201).json({ postId: result.postId, acceptedAt: result.acceptedAt });
    } catch (error) {
      if (error instanceof LinkedInApiError && error.status === 429) {
        await markLinkedInPostRateLimited(prisma, account.id, parsed.data.idempotencyKey, error.retryAfterMs);
        if (error.retryAfterMs !== undefined) response.setHeader("Retry-After", String(Math.max(0, Math.ceil(error.retryAfterMs / 1000))));
        response.status(429).json({ error: "LinkedIn is rate limiting requests. Please retry later." });
        return;
      }
      const definitiveRejection = error instanceof LinkedInApiError && [400, 401, 403].includes(error.status);
      if (definitiveRejection) {
        await prisma.outboundDelivery.updateMany({
          where: { channelAccountId: account.id, idempotencyKey: parsed.data.idempotencyKey, status: "PROCESSING" },
          data: { status: "FAILED", errorCode: "PROVIDER_SEND_REJECTED" },
        }).catch(() => undefined);
      } else {
        await markLinkedInPostOutcomeUnknown(prisma, account.id, parsed.data.idempotencyKey);
      }
      if (error instanceof LinkedInApiError && error.status === 401) {
        await markLinkedInReconnectRequired(prisma, {
          id: account.id, tenantId: account.tenantId, agentId: account.agentId,
        });
        response.status(409).json({ error: "LinkedIn rejected the access token. Reconnect the member account to continue publishing." });
        return;
      }
      const status = error instanceof LinkedInApiError && [400, 403, 429].includes(error.status) ? error.status : 502;
      response.status(status).json({ error: error instanceof LinkedInApiError && error.status === 429 ? "LinkedIn is rate limiting requests. Please retry later." : "LinkedIn post could not be published. Check the account permissions and try again." });
    }
  });


  router.post("/agents/:agentId/channels/:accountId/linkedin/organizations/:organizationId/media", requireAuth, async (request, response) => {
    const auth = request.auth;
    if (!auth) { response.status(401).json({ error: "Authentication required" }); return; }
    const organizationId = String(request.params.organizationId);
    if (!/^[0-9]{1,30}$/.test(organizationId)) { response.status(400).json({ error: "LinkedIn organization ID is invalid" }); return; }
    const parsed = z.object({
      imageBase64: z.string().min(4).max(11_184_812),
      mimeType: z.enum(["image/jpeg", "image/png", "image/gif"]),
    }).safeParse(request.body);
    if (!parsed.success) { response.status(400).json({ error: "Provide a base64-encoded JPEG, PNG, or GIF image up to 8 MiB" }); return; }
    const image = Buffer.from(parsed.data.imageBase64, "base64");
    if (!image.byteLength || image.byteLength > 8 * 1024 * 1024 || image.toString("base64").replace(/=+$/, "") !== parsed.data.imageBase64.replace(/=+$/, "")) {
      response.status(400).json({ error: "Image payload is invalid or exceeds 8 MiB" }); return;
    }
    const isJpeg = parsed.data.mimeType === "image/jpeg" && image[0] === 0xff && image[1] === 0xd8 && image[2] === 0xff;
    const isPng = parsed.data.mimeType === "image/png" && image.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const isGif = parsed.data.mimeType === "image/gif" && ["GIF87a", "GIF89a"].includes(image.subarray(0, 6).toString("ascii"));
    if (!isJpeg && !isPng && !isGif) {
      response.status(400).json({ error: "Image bytes do not match the declared JPEG, PNG, or GIF MIME type" }); return;
    }
    const account = await prisma.channelAccount.findFirst({
      where: { id: String(request.params.accountId), agentId: String(request.params.agentId), tenantId: auth.tenantId, provider: Provider.LINKEDIN, status: "CONNECTED" },
      include: { credential: true },
    });
    if (!account) { response.status(404).json({ error: "Connected LinkedIn account not found" }); return; }
    const scopes = Array.isArray(account.credential?.scopes) ? account.credential.scopes : [];
    if (!scopes.includes("w_organization_social")) {
      response.status(403).json({ error: "This LinkedIn token lacks w_organization_social. Reconnect and grant organization publishing permission after LinkedIn app approval." }); return;
    }
    try {
      await quotaGate?.("linkedin", "media.organization.upload", linkedInQuotaAccount(account), organizationId);
    } catch (error) {
      if (error instanceof ProviderRateLimitError) {
        if (error.retryAfterMs !== undefined) response.setHeader("Retry-After", String(Math.max(1, Math.ceil(error.retryAfterMs / 1000))));
        response.status(429).json({ error: "LinkedIn media-upload quota reached. Please retry later." });
      } else response.status(503).json({ error: "LinkedIn quota service is unavailable." });
      return;
    }
    const expiresAt = account.credential?.expiresAt?.getTime() ?? 0;
    if (expiresAt && expiresAt <= Date.now() + 60_000) {
      response.status(409).json({ error: "LinkedIn token is expired. Reconnect the account before uploading media." }); return;
    }
    try {
      const result = await uploadLinkedInOrganizationImage({
        accessToken: unseal(account.credential?.accessTokenCipher ?? null),
        organizationId,
        image,
        mimeType: parsed.data.mimeType,
        version: process.env.LINKEDIN_API_VERSION || "",
      }, fetcher);
      await prisma.auditLog.create({
        data: {
          tenantId: auth.tenantId, agentId: account.agentId, action: "linkedin.organization_media.uploaded",
          resourceType: "channel_account", resourceId: account.id,
          metadata: { organizationId, imageUrn: result.imageUrn, mimeType: parsed.data.mimeType, byteSize: image.byteLength },
        },
      });
      response.status(201).json({ imageUrn: result.imageUrn, organizationId });
    } catch (error) {
      const status = error instanceof LinkedInApiError && [400, 401, 403, 429].includes(error.status) ? error.status : 502;
      if (error instanceof LinkedInApiError && error.status === 401) {
        await markLinkedInReconnectRequired(prisma, {
          id: account.id, tenantId: account.tenantId, agentId: account.agentId,
        });
      }
      if (error instanceof LinkedInApiError && error.status === 429 && error.retryAfterMs !== undefined) response.setHeader("Retry-After", String(Math.max(0, Math.ceil(error.retryAfterMs / 1000))));
      response.status(status).json({ error: error instanceof LinkedInApiError && error.status === 429 ? "LinkedIn is rate limiting requests. Please retry later." : "LinkedIn image upload failed. Check the image and account permissions." });
    }
  });

  router.post("/agents/:agentId/channels/:accountId/linkedin/organizations/:organizationId/posts", requireAuth, async (request, response) => {
    const auth = request.auth;
    if (!auth) { response.status(401).json({ error: "Authentication required" }); return; }
    const organizationId = String(request.params.organizationId);
    const parsed = z.object({
      text: z.string().trim().min(1).max(3000),
      idempotencyKey: linkedinIdempotencyKeySchema,
      imageUrn: z.string().regex(/^urn:li:image:[A-Za-z0-9_-]+$/).optional(),
    }).safeParse(request.body);
    if (!/^[0-9]{1,30}$/.test(organizationId)) { response.status(400).json({ error: "LinkedIn organization ID is invalid" }); return; }
    if (!parsed.success) { response.status(400).json({ error: "Post text must contain 1–3000 characters and imageUrn must be a LinkedIn image URN" }); return; }
    const account = await prisma.channelAccount.findFirst({
      where: { id: String(request.params.accountId), agentId: String(request.params.agentId), tenantId: auth.tenantId, provider: Provider.LINKEDIN, status: "CONNECTED" },
      include: { credential: true },
    });
    if (!account) { response.status(404).json({ error: "Connected LinkedIn account not found" }); return; }
    const scopes = Array.isArray(account.credential?.scopes) ? account.credential.scopes : [];
    if (!scopes.includes("w_organization_social")) {
      response.status(403).json({ error: "This LinkedIn token lacks w_organization_social. Reconnect and grant organization publishing permission after LinkedIn app approval." }); return;
    }
    const expiresAt = account.credential?.expiresAt?.getTime() ?? 0;
    if (expiresAt && expiresAt <= Date.now() + 60_000) {
      response.status(409).json({ error: "LinkedIn token is expired. Reconnect the account before publishing." }); return;
    }
    let accessToken: string;
    try { accessToken = unseal(account.credential?.accessTokenCipher ?? null); }
    catch { response.status(409).json({ error: "LinkedIn access token is unavailable. Reconnect the account before publishing." }); return; }
    const version = process.env.LINKEDIN_API_VERSION || "";
    if (!/^[0-9]{6}$/.test(version)) { response.status(503).json({ error: "LinkedIn publishing is not configured correctly." }); return; }
    const reservation = await reserveLinkedInPost(prisma, account, parsed.data.idempotencyKey);
    if (reservation === "sent") {
      const prior = await prisma.outboundDelivery.findUnique({
        where: { channelAccountId_idempotencyKey: { channelAccountId: account.id, idempotencyKey: parsed.data.idempotencyKey } },
        select: { externalMessageId: true },
      });
      response.json({ postId: prior?.externalMessageId, organizationId, duplicate: true });
      return;
    }
    if (reservation === "rate_limited") {
      const prior = await prisma.outboundDelivery.findUnique({
        where: { channelAccountId_idempotencyKey: { channelAccountId: account.id, idempotencyKey: parsed.data.idempotencyKey } },
        select: { retryAfterAt: true },
      });
      const retryAfterSeconds = prior?.retryAfterAt
        ? Math.max(1, Math.ceil((prior.retryAfterAt.getTime() - Date.now()) / 1000))
        : 1;
      response.setHeader("Retry-After", String(retryAfterSeconds));
      response.status(429).json({ error: "LinkedIn requested a delay before retrying this post." });
      return;
    }
    if (reservation === "conflict") { response.status(409).json({ error: "This LinkedIn post request is already processing or has an unknown provider outcome; do not retry with this key." }); return; }
    if (reservation === "unavailable") { response.status(503).json({ error: "Could not reserve LinkedIn post delivery." }); return; }
    try {
      await quotaGate?.("linkedin", "posts.organization.create", linkedInQuotaAccount(account), organizationId);
    } catch (error) {
      if (error instanceof ProviderRateLimitError) {
        await markLinkedInPostRateLimited(prisma, account.id, parsed.data.idempotencyKey, error.retryAfterMs);
        if (error.retryAfterMs !== undefined) response.setHeader("Retry-After", String(Math.max(1, Math.ceil(error.retryAfterMs / 1000))));
        response.status(429).json({ error: "LinkedIn publishing quota reached. Please retry later." });
      } else {
        await prisma.outboundDelivery.updateMany({
          where: { channelAccountId: account.id, idempotencyKey: parsed.data.idempotencyKey, status: "PROCESSING" },
          data: { status: "FAILED", errorCode: "QUOTA_SERVICE_UNAVAILABLE" },
        }).catch(() => undefined);
        response.status(503).json({ error: "LinkedIn quota service is unavailable." });
      }
      return;
    }
    try {
      const result = await createLinkedInOrganizationPost({
        accessToken,
        organizationId,
        text: parsed.data.text,
        imageUrn: parsed.data.imageUrn,
        version,
      }, fetcher);
      await markLinkedInPostAccepted(prisma, account.id, parsed.data.idempotencyKey, result.postId);
      await prisma.auditLog.create({
        data: {
          tenantId: auth.tenantId, agentId: account.agentId, action: "linkedin.organization_post.published",
          resourceType: "channel_account", resourceId: account.id,
          metadata: { organizationId, postId: result.postId, hasImage: Boolean(parsed.data.imageUrn) },
        },
      }).catch(() => { console.error("LinkedIn organization post was published but audit log persistence failed"); });
      response.status(201).json({ postId: result.postId, acceptedAt: result.acceptedAt, organizationId });
    } catch (error) {
      if (error instanceof LinkedInApiError && error.status === 429) {
        await markLinkedInPostRateLimited(prisma, account.id, parsed.data.idempotencyKey, error.retryAfterMs);
        if (error.retryAfterMs !== undefined) response.setHeader("Retry-After", String(Math.max(0, Math.ceil(error.retryAfterMs / 1000))));
        response.status(429).json({ error: "LinkedIn is rate limiting requests. Please retry later." });
        return;
      }
      const definitiveRejection = error instanceof LinkedInApiError && [400, 401, 403].includes(error.status);
      if (definitiveRejection) {
        await prisma.outboundDelivery.updateMany({
          where: { channelAccountId: account.id, idempotencyKey: parsed.data.idempotencyKey, status: "PROCESSING" },
          data: { status: "FAILED", errorCode: "PROVIDER_SEND_REJECTED" },
        }).catch(() => undefined);
      } else {
        await markLinkedInPostOutcomeUnknown(prisma, account.id, parsed.data.idempotencyKey);
      }
      const status = error instanceof LinkedInApiError && [400, 401, 403, 429].includes(error.status) ? error.status : 502;
      if (error instanceof LinkedInApiError && error.status === 401) {
        await markLinkedInReconnectRequired(prisma, {
          id: account.id, tenantId: account.tenantId, agentId: account.agentId,
        });
      }
      response.status(status).json({ error: error instanceof LinkedInApiError && error.status === 429 ? "LinkedIn is rate limiting requests. Please retry later." : "LinkedIn organization post could not be published. Check Page access and permissions." });
    }
  });

  return router;
}
