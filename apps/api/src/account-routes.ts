import { Router, type RequestHandler } from "express";
import { Prisma, PrismaClient } from "@prisma/client";

export function createAccountManagementRouter(
  prisma: PrismaClient,
  requireAuth: RequestHandler,
): Router {
  const router = Router();

  router.delete("/agents/:agentId/accounts/:accountId", requireAuth, async (request, response) => {
    const auth = request.auth;
    if (!auth) {
      response.status(401).json({ error: "Authentication required" });
      return;
    }
    const agentId = String(request.params.agentId);
    const accountId = String(request.params.accountId);
    const account = await prisma.channelAccount.findFirst({
      where: { id: accountId, agentId, tenantId: auth.tenantId },
      select: { id: true, provider: true, status: true },
    });
    if (!account) {
      response.status(404).json({ error: "Connected channel account not found" });
      return;
    }

    try {
      const result = await prisma.$transaction(async (tx) => {
        const lockKey = auth.tenantId + ":" + agentId + ":" + account.provider.toLowerCase();
        await tx.$queryRawUnsafe("SELECT pg_advisory_xact_lock(hashtext($1))", lockKey);
        const updated = await tx.channelAccount.updateMany({
          where: {
            id: account.id,
            agentId,
            tenantId: auth.tenantId,
            status: { not: "DISCONNECTED" },
          },
          data: { status: "DISCONNECTED" },
        });
        await tx.encryptedCredential.deleteMany({ where: { channelAccountId: account.id } });
        await tx.providerEvent.updateMany({
          where: { channelAccountId: account.id, processedAt: null },
          data: { processedAt: new Date(), processingError: "Account disconnected before event processing" },
        });
        if (updated.count === 1) {
          await tx.auditLog.create({
            data: {
              tenantId: auth.tenantId,
              agentId,
              action: "channel_account.disconnected",
              resourceType: "channel_account",
              resourceId: account.id,
              metadata: {
                provider: account.provider,
                credentialsDeleted: true,
                providerGrantRevocationRequired: true,
              } as Prisma.InputJsonValue,
            },
          });
        }
        return { changed: updated.count === 1 };
      });
      response.json({
        accountId: account.id,
        status: "DISCONNECTED",
        credentialsDeleted: true,
        providerGrantRevocationRequired: true,
        changed: result.changed,
      });
    } catch {
      response.status(503).json({ error: "Could not disconnect channel account" });
    }
  });

  return router;
}
