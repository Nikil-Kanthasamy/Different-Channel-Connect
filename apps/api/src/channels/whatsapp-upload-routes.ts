import express, { Router, type RequestHandler } from "express";
import { PrismaClient, Provider } from "@prisma/client";
import { decodeEncryptionKeyring, decryptSecret } from "../security/token-crypto.js";
import { ProviderRateLimitError } from "../email/http-response.js";
import { ProviderQuotaUnavailableError } from "../security/provider-quota.js";
import { uploadWhatsAppMedia } from "./whatsapp-cloud.js";
import type { ConnectedAccount } from "./adapter.js";
import type { MessagingQuotaGate } from "./messaging-registry.js";

function accessTokenFromCipher(cipher: Uint8Array | null): string {
  if (!cipher) throw new Error("WhatsApp access token is not configured for this account");
  return decryptSecret(JSON.parse(Buffer.from(cipher).toString("utf8")), decodeEncryptionKeyring());
}

/** Accepts raw binary uploads; clients send the file bytes with application/octet-stream. */
export function createWhatsAppUploadRouter(
  prisma: PrismaClient,
  requireAuth: RequestHandler,
  fetcher: typeof fetch = fetch,
  quotaGate?: MessagingQuotaGate,
): Router {
  const router = Router();
  router.post(
    "/agents/:agentId/channels/:accountId/media",
    requireAuth,
    express.raw({ type: "application/octet-stream", limit: "20mb" }),
    async (request, response) => {
      if (!request.auth) {
        response.status(401).json({ error: "Authentication required" });
        return;
      }
      if (!Buffer.isBuffer(request.body) || request.body.length === 0) {
        response.status(400).json({ error: "Upload a non-empty file as application/octet-stream" });
        return;
      }
      const mimeType = request.header("x-media-type") || "";
      const encodedFileName = request.header("x-file-name") || "attachment";
      let fileName = encodedFileName;
      try { fileName = decodeURIComponent(encodedFileName); } catch { /* Preserve a raw filename from non-browser clients. */ }
      try {
        const account = await prisma.channelAccount.findFirst({
          where: {
            id: String(request.params.accountId),
            agentId: String(request.params.agentId),
            tenantId: request.auth.tenantId,
            provider: Provider.WHATSAPP,
            status: "CONNECTED",
          },
          select: { id: true, externalAccountId: true, tenantId: true },
        });
        if (!account) {
          response.status(404).json({ error: "Connected WhatsApp account not found" });
          return;
        }
        const connected: ConnectedAccount = {
          provider: "whatsapp",
          externalAccountId: account.externalAccountId,
          capabilities: [],
          metadata: { channelAccountId: account.id, tenantId: account.tenantId },
        };
        await quotaGate?.("whatsapp", "media.upload", connected, account.externalAccountId);
        const credential = await prisma.encryptedCredential.findUnique({
          where: { channelAccountId: account.id },
          select: { accessTokenCipher: true },
        });
        const result = await uploadWhatsAppMedia({
          phoneNumberId: account.externalAccountId,
          accessToken: accessTokenFromCipher(credential?.accessTokenCipher ?? null),
          bytes: request.body,
          mimeType,
          fileName,
          graphApiVersion: process.env.WHATSAPP_GRAPH_API_VERSION || "",
        }, fetcher);
        response.status(201).json({
          mediaId: result.mediaId,
          fileName: result.fileName,
          mimeType: result.mimeType,
          byteSize: result.byteSize,
        });
      } catch (error) {
        if (error instanceof ProviderQuotaUnavailableError) {
          response.status(503).json({ error: "WhatsApp quota service is unavailable" });
          return;
        }
        if (error instanceof ProviderRateLimitError) {
          if (error.retryAfterMs !== undefined) response.setHeader("Retry-After", String(Math.max(0, Math.ceil(error.retryAfterMs / 1000))));
          response.status(429).json({ error: "WhatsApp is rate limiting media uploads. Please retry later." });
          return;
        }
        response.status(502).json({ error: "WhatsApp media upload failed. Check the media and account permissions, then try again." });
      }
    },
  );
  return router;
}
