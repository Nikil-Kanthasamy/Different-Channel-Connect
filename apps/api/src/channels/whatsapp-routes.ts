import { Router, type RequestHandler } from "express";
import { Prisma, PrismaClient, Provider } from "@prisma/client";
import { z } from "zod";
import { configuredProviderAccountMaximum, evaluateAccountCapacity, ProviderAccountCapacityError } from "./capacity.js";
import { ProviderRateLimitError, readProviderErrorDetail } from "../email/http-response.js";
import { decodeActiveEncryptionKey, encryptSecret } from "../security/token-crypto.js";

function sealAccessToken(token: string): Uint8Array<ArrayBuffer> {
  const encrypted = encryptSecret(
    token,
    decodeActiveEncryptionKey(),
    process.env.TOKEN_ENCRYPTION_KEY_ID || "local-v1",
  );
  const serialized = Buffer.from(JSON.stringify(encrypted), "utf8");
  const output = new Uint8Array(new ArrayBuffer(serialized.length));
  output.set(serialized);
  return output;
}

function graphVersion(): string {
  const value = process.env.WHATSAPP_GRAPH_API_VERSION || "";
  if (!/^v\d+\.\d+$/.test(value)) {
    throw new Error("WHATSAPP_GRAPH_API_VERSION must be configured (for example vNN.N)");
  }
  return value;
}

const connectSchema = z.object({
  phoneNumberId: z.string().trim().regex(/^\d{5,32}$/),
  businessAccountId: z.string().trim().regex(/^\d{5,32}$/).optional(),
  accessToken: z.string().min(20).max(4096),
  displayName: z.string().trim().min(1).max(200).optional(),
});

export type WhatsAppConnectionQuotaGate = (
  operation: string,
  identity: { tenant: string; account: string },
) => Promise<void>;

export function createWhatsAppRouter(
  prisma: PrismaClient,
  requireAuth: RequestHandler,
  fetcher: typeof fetch = fetch,
  quotaGate?: WhatsAppConnectionQuotaGate,
): Router {
  const router = Router();

  router.post("/agents/:agentId/providers/whatsapp/connect", requireAuth, async (request, response) => {
    const auth = request.auth;
    if (!auth) {
      response.status(401).json({ error: "Authentication required" });
      return;
    }
    const parsed = connectSchema.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: "Invalid WhatsApp Cloud API connection details", details: parsed.error.flatten() });
      return;
    }
    const agent = await prisma.agent.findFirst({
      where: { id: String(request.params.agentId), tenantId: auth.tenantId },
      select: { id: true },
    });
    if (!agent) {
      response.status(404).json({ error: "Agent not found" });
      return;
    }

    const { phoneNumberId, businessAccountId, accessToken, displayName } = parsed.data;
    let profile: { id?: string; display_phone_number?: string; verified_name?: string };
    let verifiedBusinessAccountId: string | undefined;
    let verifiedWabaMessagingLimit: string | undefined;
    try {
      const version = graphVersion();
      // Connection verification is a real Meta Graph API request and must share
      // the same configured provider budgets as other WhatsApp API operations.
      await quotaGate?.("phone_number.profile", { tenant: auth.tenantId, account: phoneNumberId });
      const url = new URL(`https://graph.facebook.com/${version}/${encodeURIComponent(phoneNumberId)}`);
      url.searchParams.set("fields", "id,display_phone_number,verified_name");
      const providerResponse = await fetcher(url, {
        headers: { Authorization: "Bearer " + accessToken },
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      });
      const body = await readProviderErrorDetail(providerResponse, 16 * 1024);
      if (providerResponse.status === 429) {
        let detail = body || "Rate limit exceeded";
        if (body) {
          try { detail = (JSON.parse(body) as { error?: { message?: string } }).error?.message ?? body; }
          catch { /* Keep the bounded raw response as diagnostic detail. */ }
        }
        throw new ProviderRateLimitError("WhatsApp", providerResponse.headers.get("retry-after"), detail);
      }
      const data = body ? JSON.parse(body) as { id?: string; display_phone_number?: string; verified_name?: string; error?: { message?: string } } : {};
      if (!providerResponse.ok || data.id !== phoneNumberId) {
        response.status(400).json({ error: "Meta could not verify this WhatsApp phone number and access token." });
        return;
      }
      profile = data;

      // A client-provided WABA ID is only a claim. Verify that Meta lists this
      // exact phone-number ID under that WABA before persisting it as trusted.
      if (businessAccountId) {
        // Graph edges are paginated. Follow only the opaque "after" cursor and
        // rebuild each URL against the fixed Graph host; never fetch paging.next.
        // Bound traversal so a malformed or unexpectedly large edge fails closed.
        let phoneNumberIsMember = false;
        let afterCursor: string | undefined;
        const seenCursors = new Set<string>();
        for (let page = 0; page < 20; page += 1) {
          await quotaGate?.("waba.phone_numbers", { tenant: auth.tenantId, account: businessAccountId });
          const wabaUrl = new URL(`https://graph.facebook.com/${version}/${encodeURIComponent(businessAccountId)}/phone_numbers`);
          wabaUrl.searchParams.set("fields", "id");
          wabaUrl.searchParams.set("limit", "100");
          if (afterCursor) wabaUrl.searchParams.set("after", afterCursor);
          const wabaResponse = await fetcher(wabaUrl, {
            headers: { Authorization: "Bearer " + accessToken },
            redirect: "error",
            signal: AbortSignal.timeout(15_000),
          });
          const wabaBody = await readProviderErrorDetail(wabaResponse, 64 * 1024);
          if (wabaResponse.status === 429) {
            let detail = wabaBody || "Rate limit exceeded";
            if (wabaBody) {
              try { detail = (JSON.parse(wabaBody) as { error?: { message?: string } }).error?.message ?? wabaBody; }
              catch { /* Keep the bounded raw response as diagnostic detail. */ }
            }
            throw new ProviderRateLimitError("WhatsApp", wabaResponse.headers.get("retry-after"), detail);
          }
          if (!wabaResponse.ok) {
            response.status(400).json({ error: "Meta could not verify that this phone number belongs to the supplied WhatsApp Business Account." });
            return;
          }
          const wabaData = wabaBody
            ? JSON.parse(wabaBody) as {
                data?: Array<{ id?: string }>;
                paging?: { cursors?: { after?: string } };
              }
            : {};
          if (!Array.isArray(wabaData.data)) break;
          if (wabaData.data.some((entry) => entry.id === phoneNumberId)) {
            phoneNumberIsMember = true;
            break;
          }
          const nextCursor = wabaData.paging?.cursors?.after;
          if (typeof nextCursor !== "string" || nextCursor.length === 0 || nextCursor.length > 2048 || seenCursors.has(nextCursor)) break;
          seenCursors.add(nextCursor);
          afterCursor = nextCursor;
        }
        if (!phoneNumberIsMember) {
          response.status(400).json({ error: "Meta could not verify that this phone number belongs to the supplied WhatsApp Business Account." });
          return;
        }
        verifiedBusinessAccountId = businessAccountId;

        // Capture Meta's own Business Manager messaging-tier enum for visibility.
        // This is informational only: it is not a local recipient ledger or a
        // verified numeric allowance, and unknown future enum values are retained.
        await quotaGate?.("waba.details", { tenant: auth.tenantId, account: businessAccountId });
        const detailsUrl = new URL(`https://graph.facebook.com/${version}/${encodeURIComponent(businessAccountId)}`);
        detailsUrl.searchParams.set("fields", "id,whatsapp_business_manager_messaging_limit");
        const detailsResponse = await fetcher(detailsUrl, {
          headers: { Authorization: "Bearer " + accessToken },
          redirect: "error",
          signal: AbortSignal.timeout(15_000),
        });
        const detailsBody = await readProviderErrorDetail(detailsResponse, 16 * 1024);
        if (detailsResponse.status === 429) {
          let detail = detailsBody || "Rate limit exceeded";
          if (detailsBody) {
            try { detail = (JSON.parse(detailsBody) as { error?: { message?: string } }).error?.message ?? detailsBody; }
            catch { /* Keep the bounded raw response as diagnostic detail. */ }
          }
          throw new ProviderRateLimitError("WhatsApp", detailsResponse.headers.get("retry-after"), detail);
        }
        const details = detailsBody
          ? JSON.parse(detailsBody) as { id?: string; whatsapp_business_manager_messaging_limit?: string }
          : {};
        if (!detailsResponse.ok || details.id !== businessAccountId) {
          response.status(400).json({ error: "Meta could not verify the supplied WhatsApp Business Account." });
          return;
        }
        if (typeof details.whatsapp_business_manager_messaging_limit === "string") {
          verifiedWabaMessagingLimit = details.whatsapp_business_manager_messaging_limit;
        }
      }
    } catch (error) {
      if (error instanceof ProviderRateLimitError) {
        if (error.retryAfterMs !== undefined) response.setHeader("Retry-After", String(Math.max(0, Math.ceil(error.retryAfterMs / 1000))));
        response.status(429).json({ error: "Meta is rate limiting WhatsApp connection verification. Please retry later." });
        return;
      }
      response.status(503).json({ error: "WhatsApp verification is temporarily unavailable. Please try again." });
      return;
    }

    const provider = Provider.WHATSAPP;
    const existing = await prisma.channelAccount.findUnique({
      where: { provider_externalAccountId: { provider, externalAccountId: phoneNumberId } },
      select: { id: true, tenantId: true, agentId: true, status: true },
    });
    if (existing && (existing.tenantId !== auth.tenantId || existing.agentId !== agent.id)) {
      response.status(409).json({ error: "This WhatsApp phone number is already connected to another agent" });
      return;
    }

    try {
      const account = await prisma.$transaction(async (tx) => {
        const lockKey = auth.tenantId + ":" + agent.id + ":whatsapp";
        await tx.$queryRawUnsafe("SELECT pg_advisory_xact_lock(hashtext($1))", lockKey);
        const currentAccount = existing ? await tx.channelAccount.findUnique({ where: { id: existing.id }, select: { status: true } }) : null;
        if (!currentAccount || currentAccount.status === "DISCONNECTED") {
          const count = await tx.channelAccount.count({
            where: { tenantId: auth.tenantId, agentId: agent.id, provider, status: { not: "DISCONNECTED" } },
          });
          const maximum = configuredProviderAccountMaximum();
          const capacity = evaluateAccountCapacity({
            providerId: "whatsapp",
            currentCount: count,
            requestedCount: 1,
            configuredMaximum: maximum,
          });
          if (!capacity?.allowed) throw new ProviderAccountCapacityError();
        }

        const saved = existing
          ? await tx.channelAccount.update({
              where: { id: existing.id },
              data: {
                status: "CONNECTED",
                displayName: displayName ?? profile.verified_name ?? profile.display_phone_number ?? phoneNumberId,
                emailAddress: profile.display_phone_number,
                capabilities: ["send_messages", "webhooks"] as Prisma.InputJsonValue,
                metadata: { ...(verifiedBusinessAccountId ? { verifiedBusinessAccountId } : {}), ...(verifiedWabaMessagingLimit ? { verifiedWabaMessagingLimit, verifiedWabaMessagingLimitRetrievedAt: new Date().toISOString() } : {}), displayPhoneNumber: profile.display_phone_number } as Prisma.InputJsonValue,
                connectedAt: new Date(),
              },
            })
          : await tx.channelAccount.create({
              data: {
                tenantId: auth.tenantId,
                agentId: agent.id,
                provider,
                externalAccountId: phoneNumberId,
                displayName: displayName ?? profile.verified_name ?? profile.display_phone_number ?? phoneNumberId,
                emailAddress: profile.display_phone_number,
                status: "CONNECTED",
                capabilities: ["send_messages", "webhooks"] as Prisma.InputJsonValue,
                metadata: { ...(verifiedBusinessAccountId ? { verifiedBusinessAccountId } : {}), ...(verifiedWabaMessagingLimit ? { verifiedWabaMessagingLimit, verifiedWabaMessagingLimitRetrievedAt: new Date().toISOString() } : {}), displayPhoneNumber: profile.display_phone_number } as Prisma.InputJsonValue,
                connectedAt: new Date(),
              },
            });

        await tx.encryptedCredential.upsert({
          where: { channelAccountId: saved.id },
          create: {
            channelAccountId: saved.id,
            accessTokenCipher: sealAccessToken(accessToken),
            encryptionKeyId: process.env.TOKEN_ENCRYPTION_KEY_ID || "local-v1",
            scopes: [],
          },
          update: {
            accessTokenCipher: sealAccessToken(accessToken),
            encryptionKeyId: process.env.TOKEN_ENCRYPTION_KEY_ID || "local-v1",
            expiresAt: null,
            scopes: [],
          },
        });
        await tx.auditLog.create({
          data: {
            tenantId: auth.tenantId,
            agentId: agent.id,
            action: "channel_account.connected",
            resourceType: "channel_account",
            resourceId: saved.id,
            metadata: { provider: "whatsapp", phoneNumberId } as Prisma.InputJsonValue,
          },
        });
        return saved;
      });
      response.status(201).json({
        account: {
          id: account.id,
          provider: "whatsapp",
          displayName: account.displayName,
          phoneNumber: profile.display_phone_number,
          status: account.status,
        },
      });
    } catch (error) {
      const isCapacityError = error instanceof ProviderAccountCapacityError;
      if (isCapacityError) {
        response.status(409).json({ error: "WhatsApp account capacity reached." });
        return;
      }
      if (typeof error === "object" && error !== null && "code" in error && error.code === "P2002") {
        response.status(409).json({ error: "This WhatsApp phone number is already connected" });
        return;
      }
      response.status(503).json({ error: "Could not save WhatsApp account connection" });
    }
  });

  return router;
}
