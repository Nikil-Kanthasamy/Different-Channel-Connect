import { Router, type RequestHandler } from "express";
import { Prisma, PrismaClient, Provider } from "@prisma/client";
import { z } from "zod";
import { evaluateAccountCapacity } from "./capacity.js";
import { createLinkedInMemberPost, getLinkedInProfile } from "./linkedin-cloud.js";
import { decodeEncryptionKey, decryptSecret, encryptSecret } from "../security/token-crypto.js";

function seal(token: string): Uint8Array<ArrayBuffer> {
  const value = encryptSecret(token, decodeEncryptionKey(), process.env.TOKEN_ENCRYPTION_KEY_ID || "local-v1");
  const bytes = Buffer.from(JSON.stringify(value), "utf8");
  const output = new Uint8Array(new ArrayBuffer(bytes.length));
  output.set(bytes);
  return output;
}

function unseal(cipher: Uint8Array | null): string {
  if (!cipher) throw new Error("LinkedIn access token is not configured");
  return decryptSecret(JSON.parse(Buffer.from(cipher).toString("utf8")), decodeEncryptionKey());
}

export function createLinkedInRouter(
  prisma: PrismaClient,
  requireAuth: RequestHandler,
  fetcher: typeof fetch = fetch,
): Router {
  const router = Router();

  router.post("/agents/:agentId/providers/linkedin/connect", requireAuth, async (request, response) => {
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
    try { profile = await getLinkedInProfile(parsed.data.accessToken, fetcher); }
    catch (error) {
      response.status(400).json({ error: error instanceof Error ? error.message : "LinkedIn token verification failed" });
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
        if (!existing || existing.status === "DISCONNECTED") {
          const lockKey = auth.tenantId + ":" + agent.id + ":linkedin";
          await tx.$queryRawUnsafe("SELECT pg_advisory_xact_lock(hashtext($1))", lockKey);
          const count = await tx.channelAccount.count({
            where: { tenantId: auth.tenantId, agentId: agent.id, provider, status: { not: "DISCONNECTED" } },
          });
          const capacity = evaluateAccountCapacity({
            providerId: "linkedin", currentCount: count, requestedCount: 1,
            configuredMaximum: Number(process.env.MAX_ACCOUNTS_PER_PROVIDER_PER_AGENT) || 10,
          });
          if (!capacity?.allowed) throw new Error("LinkedIn provider account capacity reached");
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
      response.status(409).json({ error: error instanceof Error ? error.message : "Could not connect LinkedIn" });
    }
  });

  router.post("/agents/:agentId/channels/:accountId/linkedin/posts", requireAuth, async (request, response) => {
    const auth = request.auth;
    if (!auth) { response.status(401).json({ error: "Authentication required" }); return; }
    const parsed = z.object({ text: z.string().trim().min(1).max(3000) }).safeParse(request.body);
    if (!parsed.success) { response.status(400).json({ error: "Post text must contain between 1 and 3000 characters" }); return; }
    const account = await prisma.channelAccount.findFirst({
      where: {
        id: String(request.params.accountId), agentId: String(request.params.agentId),
        tenantId: auth.tenantId, provider: Provider.LINKEDIN, status: "CONNECTED",
      },
      include: { credential: true },
    });
    if (!account) { response.status(404).json({ error: "Connected LinkedIn account not found" }); return; }
    const version = process.env.LINKEDIN_API_VERSION || "";
    try {
      const result = await createLinkedInMemberPost({
        accessToken: unseal(account.credential?.accessTokenCipher ?? null),
        memberId: account.externalAccountId,
        text: parsed.data.text,
        version,
      }, fetcher);
      await prisma.auditLog.create({
        data: {
          tenantId: auth.tenantId, agentId: account.agentId, action: "linkedin.member_post.published",
          resourceType: "channel_account", resourceId: account.id,
          metadata: { postId: result.postId },
        },
      });
      response.status(201).json({ postId: result.postId, acceptedAt: result.acceptedAt });
    } catch (error) {
      response.status(502).json({ error: error instanceof Error ? error.message : "LinkedIn post failed" });
    }
  });

  return router;
}
