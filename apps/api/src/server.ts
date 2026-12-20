import "dotenv/config";
import "express-async-errors";
import cors from "cors";
import express from "express";
import helmet from "helmet";
import { Redis } from "ioredis";
import { PrismaClient, Provider } from "@prisma/client";
import { z } from "zod";
import { PROVIDERS } from "./channels/catalog.js";
import { createHealthRouter } from "./health-routes.js";
import { createAccountManagementRouter } from "./account-routes.js";
import { configuredProviderAccountMaximum, evaluateAccountCapacity } from "./channels/capacity.js";
import { emailOAuthReadiness } from "./email/oauth-config.js";
import { createEmailOAuthRouter } from "./email/oauth-routes.js";
import { createEmailInboxRouter } from "./email/inbox-routes.js";
import { startEmailSyncWorker } from "./email/sync-worker.js";
import { configureRedisEmailSyncTelemetry } from "./email/email-sync-observability.js";
import { createNativeImapRouter } from "./email/native-imap-routes.js";
import { createUnipileRouter } from "./channels/unipile-routes.js";
import { createMessagingRouter } from "./channels/messaging-routes.js";
import { createWhatsAppRouter } from "./channels/whatsapp-routes.js";
import { createInstagramRouter } from "./channels/instagram-routes.js";
import { startInstagramTokenRefreshWorker } from "./channels/instagram-token-refresh-worker.js";
import { createLinkedInRouter } from "./channels/linkedin-routes.js";
import { getLinkedInOAuthConfig } from "./channels/linkedin-cloud.js";
import { createInstagramWebhookRouter } from "./channels/instagram-webhook.js";
import { createTelegramRouter } from "./channels/telegram-routes.js";
import { createTelegramWebhookRouter, startTelegramWebhookRecoveryWorker } from "./channels/telegram-webhook.js";
import { createTelegramMediaRouter } from "./channels/telegram-media.js";
import { createWhatsAppWebhookRouter } from "./channels/whatsapp-webhook-routes.js";
import { createWhatsAppMediaRouter } from "./channels/whatsapp-media.js";
import { createInstagramMediaRouter, startInstagramMediaRetentionWorker } from "./channels/instagram-media.js";
import { createWhatsAppUploadRouter } from "./channels/whatsapp-upload-routes.js";
import { startWhatsAppWebhookRecoveryWorker } from "./channels/whatsapp-webhook-recovery.js";
import { createLegacyMessagingAdapterRegistry, type MessagingQuotaGate } from "./channels/messaging-registry.js";
import { createSenderRuleRouter } from "./channels/sender-rule-routes.js";
import { handleUnipileWebhook, unipileWebhookErrorResponse } from "./channels/unipile-webhook.js";
import { startUnipileWebhookRecoveryWorker } from "./channels/unipile-webhook-recovery.js";
import { createSessionToken, hashPassword, sessionAuth, verifyPasswordOrDummy } from "./security/auth.js";
import { configuredPositiveInteger, createApiRateLimit, createAuthRateLimit, createRedisApiRateLimit, createRedisAuthRateLimit, createRedisTenantApiRateLimit, createTenantApiRateLimit } from "./security/rate-limit.js";
import { parseAllowedOrigins, parseTrustedProxyAddresses } from "./security/http-config.js";
import { startSessionCleanupWorker } from "./security/session-cleanup-worker.js";
import { isEncryptionKeyringConfigured } from "./security/token-crypto.js";
import { isWhatsAppProviderConfigured } from "./provider-readiness.js";
import { createProviderQuotaService, consumeProviderQuotaForGate, parseProviderQuotaMode, type ProviderQuotaDecision, type ProviderQuotaGateDecision, type ProviderQuotaProvider } from "./security/provider-quota.js";
import { createProviderQuotaTelemetry } from "./security/provider-quota-telemetry.js";
import { ProviderRateLimitError } from "./email/http-response.js";

const app = express();
// Forwarded client addresses are trusted only from explicitly configured proxy IPs/CIDRs.
app.set("trust proxy", parseTrustedProxyAddresses(process.env.TRUSTED_PROXY_IPS));
const prisma = new PrismaClient();
const port = Number(process.env.PORT ?? 4101);
const credentialEncryptionConfigured = isEncryptionKeyringConfigured();
const redis = process.env.REDIS_URL
  ? new Redis(process.env.REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 1, enableOfflineQueue: false })
  : undefined;
// Validate explicit provider quota policy before accepting traffic; enabled policies require shared Redis.
const providerQuotaMode = parseProviderQuotaMode(process.env.PROVIDER_QUOTA_MODE);
const providerQuotaService = createProviderQuotaService(redis, process.env.PROVIDER_QUOTA_POLICIES_JSON, providerQuotaMode);
const providerQuotaTelemetry = createProviderQuotaTelemetry(redis);
function logProviderQuotaShadowLimit(provider: ProviderQuotaProvider, operation: string, decision: ProviderQuotaDecision): boolean {
  if (decision.status === "limited") {
    console.warn("Provider quota limit reached", { provider, operation, scope: decision.scope, retryAfterMs: decision.retryAfterMs });
    return false;
  }
  if (decision.status !== "shadow_limited") return false;
  console.warn("Provider quota shadow limit observed", {
    provider, operation, scope: decision.scope, retryAfterMs: decision.retryAfterMs,
  });
  return true;
}
async function consumeAndRecordProviderQuota(
  provider: ProviderQuotaProvider,
  operation: string,
  identity: import("./security/provider-quota.js").ProviderQuotaIdentity,
): Promise<ProviderQuotaGateDecision> {
  try {
    const decision = await consumeProviderQuotaForGate(providerQuotaService, provider, operation, identity);
    await providerQuotaTelemetry.record(provider, operation, decision.status);
    return decision;
  } catch (error) {
    await providerQuotaTelemetry.record(provider, operation, "unavailable");
    throw error;
  }
}
if (providerQuotaService.requiresScope("gmail", "application") && !process.env.GOOGLE_CLOUD_PROJECT_ID?.trim()) {
  throw new Error("GOOGLE_CLOUD_PROJECT_ID is required for enabled Gmail application-scope quota policies");
}
// Gmail's per-request quota gate is shared by interactive routes and the sync worker.
// Limits and operation costs come only from operator-supplied policy; this code invents no provider defaults.
const gmailQuotaGate = async (operation: string, account: import("./channels/adapter.js").ConnectedAccount) => {
  const tenantId = account.metadata?.tenantId;
  const decision = await consumeAndRecordProviderQuota("gmail", operation, {
    application: process.env.GOOGLE_CLOUD_PROJECT_ID,
    tenant: typeof tenantId === "string" ? tenantId : undefined,
    account: account.externalAccountId,
    resource: account.externalAccountId,
  });
  if (logProviderQuotaShadowLimit("gmail", operation, decision)) return;
  if (decision.status === "limited") {
    throw new ProviderRateLimitError(
      "Gmail API",
      String(Math.ceil(decision.retryAfterMs / 1000)),
      "Configured application quota exceeded",
    );
  }
};
if (providerQuotaService.requiresScope("microsoft_graph", "application") && !process.env.MICROSOFT_CLIENT_ID?.trim()) {
  throw new Error("MICROSOFT_CLIENT_ID is required for enabled Microsoft Graph application-scope quota policies");
}
const microsoftGraphQuotaGate = async (operation: string, account: import("./channels/adapter.js").ConnectedAccount) => {
  const tenantId = account.metadata?.tenantId;
  const decision = await consumeAndRecordProviderQuota("microsoft_graph", operation, {
    application: process.env.MICROSOFT_CLIENT_ID,
    tenant: typeof tenantId === "string" ? tenantId : undefined,
    account: account.externalAccountId,
    resource: account.externalAccountId,
  });
  if (logProviderQuotaShadowLimit("microsoft_graph", operation, decision)) return;
  if (decision.status === "limited") {
    throw new ProviderRateLimitError(
      "Microsoft Graph",
      String(Math.ceil(decision.retryAfterMs / 1000)),
      "Configured application quota exceeded",
    );
  }
};
const emailOAuthQuotaGate = async (
  provider: "gmail" | "microsoft_graph",
  operation: "oauth.token.exchange" | "profile.verify",
  identity: { tenant: string; account: string },
) => {
  const application = provider === "gmail" ? process.env.GOOGLE_CLOUD_PROJECT_ID : process.env.MICROSOFT_CLIENT_ID;
  const decision = await consumeAndRecordProviderQuota(provider, operation, {
    application,
    tenant: identity.tenant,
    account: identity.account,
    resource: identity.account,
  });
  if (logProviderQuotaShadowLimit(provider, operation, decision)) return;
  if (decision.status === "limited") {
    throw new ProviderRateLimitError(
      provider === "gmail" ? "Gmail OAuth" : "Microsoft OAuth",
      String(Math.ceil(decision.retryAfterMs / 1000)),
      "Configured application quota exceeded",
    );
  }
};
if ((providerQuotaService.requiresScope("whatsapp", "application") || providerQuotaService.requiresScope("instagram", "application")) && !process.env.META_APP_ID?.trim()) {
  throw new Error("META_APP_ID is required for enabled Meta messaging application-scope quota policies");
}
if (providerQuotaService.requiresScope("telegram", "application") && !process.env.TELEGRAM_QUOTA_APPLICATION_ID?.trim()) {
  throw new Error("TELEGRAM_QUOTA_APPLICATION_ID is required for enabled Telegram application-scope quota policies");
}
if (providerQuotaService.requiresScope("linkedin", "application") && !process.env.LINKEDIN_CLIENT_ID?.trim()) {
  throw new Error("LINKEDIN_CLIENT_ID is required for enabled LinkedIn application-scope quota policies");
}
if (providerQuotaService.requiresScope("unipile", "application") && !process.env.UNIPILE_DSN?.trim()) {
  throw new Error("UNIPILE_DSN is required for enabled Unipile application-scope quota policies");
}
const unipileEmailQuotaGate = async (operation: string, account: import("./channels/adapter.js").ConnectedAccount) => {
  const tenantId = account.metadata?.tenantId;
  const decision = await consumeAndRecordProviderQuota("unipile", operation, {
    application: process.env.UNIPILE_DSN,
    tenant: typeof tenantId === "string" ? tenantId : undefined,
    account: account.externalAccountId,
    resource: account.externalAccountId,
  });
  if (logProviderQuotaShadowLimit("unipile", operation, decision)) return;
  if (decision.status === "limited") {
    throw new ProviderRateLimitError(
      "Unipile",
      String(Math.ceil(decision.retryAfterMs / 1000)),
      "Configured application quota exceeded",
    );
  }
};
const nativeEmailQuotaGate = async (
  provider: "imap" | "smtp",
  operation: string,
  account: import("./channels/adapter.js").ConnectedAccount,
  serverHost: string,
) => {
  const tenantId = account.metadata?.tenantId;
  const decision = await consumeAndRecordProviderQuota(provider, operation, {
    application: serverHost,
    tenant: typeof tenantId === "string" ? tenantId : undefined,
    account: account.externalAccountId,
    resource: serverHost,
  });
  if (logProviderQuotaShadowLimit(provider, operation, decision)) return;
  if (decision.status === "limited") {
    throw new ProviderRateLimitError(
      provider.toUpperCase(),
      String(Math.ceil(decision.retryAfterMs / 1000)),
      "Configured application quota exceeded",
    );
  }
};
const whatsappConnectionQuotaGate = async (
  operation: string,
  identity: { tenant: string; account: string },
) => {
  const decision = await consumeAndRecordProviderQuota("whatsapp", operation, {
    application: process.env.META_APP_ID,
    tenant: identity.tenant,
    account: identity.account,
  });
  if (logProviderQuotaShadowLimit("whatsapp", operation, decision)) return;
  if (decision.status === "limited") {
    throw new ProviderRateLimitError(
      "WhatsApp",
      String(Math.ceil(decision.retryAfterMs / 1000)),
      "Configured application quota exceeded",
    );
  }
};
const telegramConnectionQuotaGate = async (
  operation: string,
  identity: { tenant: string; account: string },
) => {
  const decision = await consumeAndRecordProviderQuota("telegram", operation, {
    application: process.env.TELEGRAM_QUOTA_APPLICATION_ID,
    tenant: identity.tenant,
    account: identity.account,
  });
  if (logProviderQuotaShadowLimit("telegram", operation, decision)) return;
  if (decision.status === "limited") {
    throw new ProviderRateLimitError(
      "Telegram",
      String(Math.ceil(decision.retryAfterMs / 1000)),
      "Configured application quota exceeded",
    );
  }
};
const messagingQuotaGate: MessagingQuotaGate = async (provider, operation, account, resource) => {
  const tenantId = account.metadata?.tenantId;
  const application = provider === "whatsapp" || provider === "instagram"
    ? process.env.META_APP_ID
    : provider === "telegram"
      ? process.env.TELEGRAM_QUOTA_APPLICATION_ID
      : provider === "unipile"
        ? process.env.UNIPILE_DSN
        : provider === "linkedin"
          ? process.env.LINKEDIN_CLIENT_ID
          : undefined;
  const decision = await consumeAndRecordProviderQuota(provider, operation, {
    application,
    tenant: typeof tenantId === "string" ? tenantId : undefined,
    account: account.externalAccountId,
    resource: resource ?? account.externalAccountId,
  });
  if (logProviderQuotaShadowLimit(provider, operation, decision)) return;
  if (decision.status === "limited") {
    throw new ProviderRateLimitError(
      provider.toUpperCase(),
      String(Math.ceil(decision.retryAfterMs / 1000)),
      "Configured application quota exceeded",
    );
  }
};

if (redis) {
  configureRedisEmailSyncTelemetry({
    hincrby: (key, field, increment) => redis.hincrby(key, field, increment),
    eval: (script, numberOfKeys, ...args) => redis.eval(script, numberOfKeys, ...args),
    hgetall: (key) => redis.hgetall(key),
  });
}
const webhookRateLimit = redis
  ? createRedisApiRateLimit(redis, { maxRequests: 300, keyPrefix: "dcc:rate-limit:webhook:" })
  : createApiRateLimit({ maxRequests: 300 });
const authRateLimit = redis ? createRedisAuthRateLimit(redis) : createAuthRateLimit();
const apiRateLimit = redis ? createRedisApiRateLimit(redis) : createApiRateLimit();

app.use(helmet());
app.use(cors({ origin: parseAllowedOrigins(process.env.WEB_ORIGIN) }));
// Signed provider callbacks are public routes and must be rate-limited before body parsing and signature verification.
app.use("/api/v1/channels/webhook", webhookRateLimit);
app.use("/api/v1/channels/unipile/callback", webhookRateLimit);
app.post("/api/v1/auth/register", authRateLimit);
app.post("/api/v1/auth/login", authRateLimit);
app.use("/api/v1/webhooks", webhookRateLimit);
app.post("/api/v1/channels/webhook/unipile", express.raw({ type: "application/json", limit: "2mb" }), async (request, response) => {
  try {
    const rawBody = Buffer.isBuffer(request.body) ? request.body : Buffer.from([]);
    const result = await handleUnipileWebhook(prisma, rawBody, request.header("unipile-signature"));
    response.status(200).json({ received: true, duplicate: result.duplicate });
  } catch (error) {
    // Never expose provider, database, or internal exception details to webhook callers.
    const safeError = unipileWebhookErrorResponse(error);
    response.status(safeError.status).json({ error: safeError.error });
  }
});
app.use("/api/v1", createWhatsAppWebhookRouter(prisma));
app.use("/api/v1", createInstagramWebhookRouter(prisma));
app.use("/api/v1", createTelegramWebhookRouter(prisma));
// Keep health probes independent of the API quota; all other API traffic is limited before body parsing.
app.use(createHealthRouter(prisma));
app.use("/api/v1", apiRateLimit);
// Email compose requests may include bounded base64 attachments; keep the larger parser scoped to mailbox routes.
app.use("/api/v1/agents/:agentId/email/accounts/:accountId", express.json({ limit: "16mb" }));
app.use("/api/v1/agents/:agentId/channels/:accountId/linkedin/organizations/:organizationId/media", express.json({ limit: "12mb" }));
app.use(express.json({ limit: "1mb" }));

// Public provider catalog/readiness and authenticated API routes are source-IP limited before parsing; provider webhooks use their dedicated early limiter.

app.get("/api/v1/providers", (_request, response) => {
  const configuredMaximum = configuredProviderAccountMaximum();
  response.json({
    providers: PROVIDERS,
    defaultMaxAccountsPerProviderPerAgent:
      Number.isSafeInteger(configuredMaximum) && configuredMaximum > 0 ? configuredMaximum : 0,
  });
});

app.get("/api/v1/providers/readiness", (_request, response) => {
  const email = emailOAuthReadiness();
  const publicCallbackBase = process.env.UNIPILE_WEBHOOK_BASE_URL || process.env.API_BASE_URL || "";
  const unipile = Boolean(
    process.env.UNIPILE_DSN &&
    process.env.UNIPILE_ACCESS_TOKEN &&
    process.env.UNIPILE_WEBHOOK_SECRET &&
    publicCallbackBase.startsWith("https://")
  );
  const telegram = Boolean(credentialEncryptionConfigured && process.env.API_BASE_URL?.startsWith("https://"));
  const linkedin = Boolean(getLinkedInOAuthConfig() && (process.env.OAUTH_STATE_SECRET?.length ?? 0) >= 32 && process.env.LINKEDIN_API_VERSION && credentialEncryptionConfigured);
  const instagram = Boolean(process.env.INSTAGRAM_GRAPH_API_VERSION && process.env.META_APP_SECRET && process.env.INSTAGRAM_WEBHOOK_VERIFY_TOKEN && credentialEncryptionConfigured && process.env.API_BASE_URL?.startsWith("https://"));
  const whatsapp = isWhatsAppProviderConfigured(process.env, credentialEncryptionConfigured);
  response.json({
    providers: {
      whatsapp, instagram, linkedin, telegram,
      gmail: email.gmail && credentialEncryptionConfigured, outlook: email.outlook && credentialEncryptionConfigured,
      imap_smtp: credentialEncryptionConfigured || unipile,
      imap_smtp_native: credentialEncryptionConfigured,
      imap_smtp_unipile: unipile,
    },
    proactiveQuotaPoliciesConfigured: providerQuotaService.configuredPolicyCount > 0,
      proactiveQuotaMode: providerQuotaService.mode,
      quotaMetricsRetentionDays: 90,
    note: "Readiness indicates valid configuration presence only; it does not verify credentials or provider connectivity.",
  });
});


app.use("/api/v1/auth", (_request, response, next) => {
  // Session tokens are returned by login and registration; prevent browser and intermediary caches from retaining them.
  response.setHeader("Cache-Control", "no-store");
  next();
});

const registerSchema = z.object({
  tenantName: z.string().trim().min(2).max(100),
  email: z.string().trim().email().max(254).transform((value) => value.toLowerCase()),
  password: z.string().min(12).max(256),
});
app.post("/api/v1/auth/register", async (request, response) => {
  const parsed = registerSchema.safeParse(request.body);
  if (!parsed.success) {
    response.status(400).json({ error: "Invalid registration details", details: parsed.error.flatten() });
    return;
  }
  try {
    const passwordHash = await hashPassword(parsed.data.password);
    const sessionToken = createSessionToken();
    const created = await prisma.$transaction(async (tx) => {
      const tenant = await tx.tenant.create({ data: { name: parsed.data.tenantName } });
      const user = await tx.user.create({
        data: { tenantId: tenant.id, email: parsed.data.email, passwordHash },
      });
      await tx.agent.create({ data: { tenantId: tenant.id, name: "Default agent" } });
      const session = await tx.session.create({
        data: { userId: user.id, tokenHash: sessionToken.tokenHash, expiresAt: sessionToken.expiresAt },
      });
      return { tenant, user, session };
    });
    response.status(201).json({
      token: sessionToken.token,
      expiresAt: created.session.expiresAt,
      user: { id: created.user.id, email: created.user.email },
      tenant: { id: created.tenant.id, name: created.tenant.name },
    });
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "P2002") {
      response.status(409).json({ error: "An account with this email already exists" });
      return;
    }
    response.status(500).json({ error: "Could not create account" });
  }
});

const loginSchema = z.object({
  email: z.string().trim().email().max(254).transform((value) => value.toLowerCase()),
  password: z.string().min(1).max(256),
});
app.post("/api/v1/auth/login", async (request, response) => {
  const parsed = loginSchema.safeParse(request.body);
  if (!parsed.success) {
    response.status(400).json({ error: "Invalid login details" });
    return;
  }
  try {
    const user = await prisma.user.findUnique({
      where: { email: parsed.data.email },
      include: { tenant: true },
    });
    const passwordValid = await verifyPasswordOrDummy(parsed.data.password, user?.passwordHash);
    if (!user || !passwordValid) {
      response.status(401).json({ error: "Invalid email or password" });
      return;
    }
    const sessionToken = createSessionToken();
    const session = await prisma.session.create({
      data: { userId: user.id, tokenHash: sessionToken.tokenHash, expiresAt: sessionToken.expiresAt },
    });
    response.json({
      token: sessionToken.token,
      expiresAt: session.expiresAt,
      user: { id: user.id, email: user.email },
      tenant: { id: user.tenant.id, name: user.tenant.name },
    });
  } catch {
    response.status(503).json({ error: "Authentication service unavailable" });
  }
});

const sessionAuthentication = sessionAuth(prisma);
const requireAuth: express.RequestHandler = (request, response, next) => {
  if (request.auth) {
    next();
    return;
  }
  void sessionAuthentication(request, response, next);
};
// Provider OAuth/hosted-auth callbacks must remain ahead of the global bearer-auth gate:
// browser redirects carry no app bearer token, and Unipile uses its one-time callback token.
// Connection initiation and account-management routes authenticate inside their routers.
// All of these routes remain covered by the source-IP API limiter registered above.
app.use("/api/v1", createUnipileRouter(prisma, requireAuth, fetch, messagingQuotaGate));
app.use("/api/v1", createLinkedInRouter(prisma, requireAuth, fetch, messagingQuotaGate));
app.use("/api/v1", createEmailOAuthRouter(prisma, requireAuth, emailOAuthQuotaGate));
const tenantRateLimitPerMinute = configuredPositiveInteger("TENANT_API_RATE_LIMIT_PER_MINUTE", 600);
const tenantApiRateLimit = redis
  ? createRedisTenantApiRateLimit(redis, { maxRequests: tenantRateLimitPerMinute })
  : createTenantApiRateLimit({ maxRequests: tenantRateLimitPerMinute });
// Every route registered below this point is authenticated; public readiness and auth endpoints are registered above.
app.use("/api/v1", requireAuth, tenantApiRateLimit);
app.use("/api/v1", createAccountManagementRouter(prisma, requireAuth));
app.use("/api/v1", createWhatsAppUploadRouter(prisma, requireAuth, fetch, messagingQuotaGate));
app.use("/api/v1", createTelegramMediaRouter(prisma, requireAuth));
app.use("/api/v1", createWhatsAppMediaRouter(prisma, requireAuth));
app.use("/api/v1", createInstagramMediaRouter(prisma, requireAuth));

app.use("/api/v1", createWhatsAppRouter(prisma, requireAuth, fetch, whatsappConnectionQuotaGate));
app.use("/api/v1", createInstagramRouter(prisma, requireAuth, fetch, messagingQuotaGate));

app.use("/api/v1", createTelegramRouter(prisma, requireAuth, fetch, telegramConnectionQuotaGate));
app.use("/api/v1", createMessagingRouter(prisma, requireAuth, createLegacyMessagingAdapterRegistry(prisma, messagingQuotaGate)));
app.use("/api/v1", createSenderRuleRouter(prisma, requireAuth));
app.use("/api/v1", createNativeImapRouter(prisma, requireAuth));
app.use("/api/v1", createEmailInboxRouter(prisma, requireAuth, gmailQuotaGate, microsoftGraphQuotaGate, unipileEmailQuotaGate, nativeEmailQuotaGate));
app.get("/api/v1/auth/me", requireAuth, async (request, response) => {
  response.json({ user: { id: request.auth!.userId, email: request.auth!.email }, tenantId: request.auth!.tenantId });
});
app.post("/api/v1/auth/logout", requireAuth, async (request, response) => {
  await prisma.session.deleteMany({ where: { id: request.auth!.sessionId, userId: request.auth!.userId } });
  response.status(204).end();
});

app.get("/api/v1/agents", requireAuth, async (request, response) => {
  const agents = await prisma.agent.findMany({
    where: { tenantId: request.auth!.tenantId },
    select: { id: true, name: true, createdAt: true },
    orderBy: { createdAt: "asc" },
  });
  response.json({ agents });
});

app.post("/api/v1/agents", requireAuth, async (request, response) => {
  const parsed = z.object({ name: z.string().trim().min(2).max(100) }).safeParse(request.body);
  if (!parsed.success) {
    response.status(400).json({ error: "Agent name must be between 2 and 100 characters" });
    return;
  }
  const agent = await prisma.agent.create({
    data: { tenantId: request.auth!.tenantId, name: parsed.data.name },
    select: { id: true, name: true, createdAt: true },
  });
  response.status(201).json({ agent });
});

app.get("/api/v1/agents/:agentId/accounts", requireAuth, async (request, response) => {
  const agent = await prisma.agent.findFirst({
    where: { id: request.params.agentId, tenantId: request.auth!.tenantId },
    select: { id: true },
  });
  if (!agent) {
    response.status(404).json({ error: "Agent not found" });
    return;
  }
  const accounts = await prisma.channelAccount.findMany({
    where: { agentId: agent.id, tenantId: request.auth!.tenantId },
    select: {
      id: true, provider: true, externalAccountId: true, displayName: true,
      emailAddress: true, status: true, connectedAt: true, lastSyncAt: true,
    },
    orderBy: { createdAt: "desc" },
  });
  response.json({ accounts });
});

const capacitySchema = z.object({
  agentId: z.string().min(1),
  providerId: z.string(),
  requestedCount: z.number().int().positive().max(20).default(1),
});
app.post("/api/v1/providers/account-capacity/check", requireAuth, async (request, response) => {
  const parsed = capacitySchema.safeParse(request.body);
  if (!parsed.success) {
    response.status(400).json({ error: "Invalid request", details: parsed.error.flatten() });
    return;
  }
  const agent = await prisma.agent.findFirst({
    where: { id: parsed.data.agentId, tenantId: request.auth!.tenantId },
    select: { id: true },
  });
  if (!agent) {
    response.status(404).json({ error: "Agent not found" });
    return;
  }
  const provider = PROVIDERS.find((item) => item.id === parsed.data.providerId);
  if (!provider) {
    response.status(404).json({ error: "Unknown provider" });
    return;
  }
  const providerEnum = parsed.data.providerId.toUpperCase() as Provider;
  const currentCount = await prisma.channelAccount.count({
    where: { agentId: agent.id, tenantId: request.auth!.tenantId, provider: providerEnum, status: { not: "DISCONNECTED" } },
  });
  const maximum = configuredProviderAccountMaximum();
  const decision = evaluateAccountCapacity({
    providerId: parsed.data.providerId,
    currentCount,
    requestedCount: parsed.data.requestedCount,
    configuredMaximum: maximum,
  });
  response.json(decision);
});

app.use((error: unknown, _request: express.Request, response: express.Response, next: express.NextFunction) => {
  if (response.headersSent) {
    next(error);
    return;
  }
  console.error("Unhandled API error", error);
  const status = typeof error === "object" && error !== null && "status" in error && typeof error.status === "number"
    ? error.status : 500;
  response.status(status === 413 ? 413 : 500).json({ error: status === 413 ? "Request body is too large" : "Internal server error" });
});

// Shared rate limits and distributed workers require Redis to be ready before
// the API accepts traffic. With offline queuing disabled, the first command
// against a lazy client would otherwise fail while the initial connection starts.
if (redis) {
  try {
    await redis.connect();
  } catch {
    console.error("Redis connection failed; refusing to start the API without shared rate limiting");
    await prisma.$disconnect().catch(() => undefined);
    redis.disconnect();
    throw new Error("Required Redis connection failed");
  }
}

const server = app.listen(port, () => {
  console.log("Different Channel Connect API listening on port " + port);
});
const emailSyncLeaseClient = redis ? {
  set: (key: string, value: string, px: "PX", ttlMs: number, nx: "NX") => redis.set(key, value, px, ttlMs, nx),
  eval: (script: string, numberOfKeys: number, ...args: string[]) => redis.eval(script, numberOfKeys, ...args),
} : undefined;
const recoveryWorkerOptions = emailSyncLeaseClient ? { leaseClient: emailSyncLeaseClient } : {};
const stopWebhookRecovery = startUnipileWebhookRecoveryWorker(prisma, recoveryWorkerOptions);
const stopWhatsAppWebhookRecovery = startWhatsAppWebhookRecoveryWorker(prisma, recoveryWorkerOptions);
const stopTelegramWebhookRecovery = startTelegramWebhookRecoveryWorker(prisma, recoveryWorkerOptions);
const stopEmailSync = startEmailSyncWorker(prisma, { ...recoveryWorkerOptions, gmailQuotaGate, microsoftGraphQuotaGate, unipileEmailQuotaGate, nativeEmailQuotaGate });
const stopInstagramTokenRefresh = startInstagramTokenRefreshWorker(prisma, recoveryWorkerOptions);
const stopInstagramMediaRetention = startInstagramMediaRetentionWorker(prisma, recoveryWorkerOptions);
const stopSessionCleanup = startSessionCleanupWorker(prisma);

const SHUTDOWN_GRACE_PERIOD_MS = 20_000;
let shutdownPromise: Promise<void> | undefined;
function shutdown(): Promise<void> {
  if (!shutdownPromise) {
    shutdownPromise = (async () => {
      // Leave time for the platform's own termination deadline if a provider call
      // or keep-alive connection prevents graceful shutdown from completing.
      const shutdownDeadline = setTimeout(() => {
        console.error("API graceful shutdown exceeded its 20-second deadline; closing connections and exiting");
        server.closeAllConnections();
        process.exit(1);
      }, SHUTDOWN_GRACE_PERIOD_MS);
      try {
        const serverClosed = new Promise<void>((resolve) => server.close(() => resolve()));
        const workerResults = await Promise.allSettled([
          stopWebhookRecovery(),
          stopWhatsAppWebhookRecovery(),
          stopTelegramWebhookRecovery(),
          stopEmailSync(),
          stopInstagramTokenRefresh(),
          stopInstagramMediaRetention(),
          stopSessionCleanup(),
        ]);
        for (const result of workerResults) {
          if (result.status === "rejected") {
            console.error("Background worker failed to stop cleanly", result.reason);
            process.exitCode = 1;
          }
        }
        await serverClosed;
        await prisma.$disconnect().catch((error) => {
          console.error("Prisma failed to disconnect during shutdown", error);
          process.exitCode = 1;
        });
        if (redis) {
          await redis.quit().catch((error) => {
            console.error("Redis failed to quit cleanly during shutdown", error);
            redis.disconnect();
            process.exitCode = 1;
          });
        }
      } finally {
        clearTimeout(shutdownDeadline);
      }
    })();
  }
  return shutdownPromise;
}
process.on("SIGINT", () => {
  void shutdown().catch((error) => { console.error("API shutdown failed", error); process.exitCode = 1; });
});
process.on("SIGTERM", () => {
  void shutdown().catch((error) => { console.error("API shutdown failed", error); process.exitCode = 1; });
});
