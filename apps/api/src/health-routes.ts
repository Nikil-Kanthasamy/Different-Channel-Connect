import express, { type Router } from "express";
import { timingSafeEqual } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { getEmailSyncMetricsSnapshot } from "./email/email-sync-observability.js";

const SERVICE = "different-channel-connect-api";

export function createHealthRouter(prisma: PrismaClient, metricsToken = process.env.METRICS_BEARER_TOKEN): Router {
  const router = express.Router();

  router.get("/health/live", (_request, response) => {
    response.json({ status: "ok", service: SERVICE });
  });

  router.get("/health", async (_request, response) => {
    try {
      await prisma.$queryRawUnsafe("SELECT 1");
      response.json({ status: "ok", database: "connected", service: SERVICE });
    } catch {
      response.status(503).json({ status: "degraded", database: "unavailable" });
    }
  });

  router.get("/health/metrics", async (request, response) => {
    // Operational metrics are sensitive even when the request is unauthorized or disabled.
    response.setHeader("Cache-Control", "no-store");
    if (!metricsToken || metricsToken.length < 32 || /\s/.test(metricsToken)) {
      response.status(404).end();
      return;
    }
    const authorization = request.header("authorization") || "";
    const supplied = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
    const suppliedBytes = Buffer.from(supplied);
    const expectedBytes = Buffer.from(metricsToken);
    if (suppliedBytes.length !== expectedBytes.length || !timingSafeEqual(suppliedBytes, expectedBytes)) {
      response.status(401).json({ error: "Unauthorized" });
      return;
    }
    try {
      const cutoff = new Date(Date.now() - 5 * 60_000);
      const [pendingWebhooks, staleWebhooks, erroredWebhooks, oldestPendingWebhook, pendingWebhooksByProvider, accountStatuses, deliveryStatuses] = await Promise.all([
        prisma.providerEvent.count({ where: { processedAt: null } }),
        prisma.providerEvent.count({ where: { processedAt: null, receivedAt: { lt: cutoff } } }),
        prisma.providerEvent.count({ where: { processedAt: null, processingError: { not: null } } }),
        prisma.providerEvent.aggregate({ where: { processedAt: null }, _min: { receivedAt: true } }),
        prisma.providerEvent.groupBy({ by: ["provider"], where: { processedAt: null }, _count: { _all: true } }),
        prisma.channelAccount.groupBy({ by: ["status"], _count: { _all: true } }),
        prisma.outboundDelivery.groupBy({ by: ["status"], _count: { _all: true } }),
      ]);
      response.json({
        service: SERVICE,
        uptimeSeconds: Math.floor(process.uptime()),
        pendingWebhookReceipts: pendingWebhooks,
        webhookReceiptsOlderThanFiveMinutes: staleWebhooks,
        webhookReceiptsWithProcessingErrors: erroredWebhooks,
        oldestPendingWebhookReceivedAt: oldestPendingWebhook._min.receivedAt?.toISOString() ?? null,
        pendingWebhookReceiptsByProvider: Object.fromEntries(pendingWebhooksByProvider.map((item) => [item.provider, item._count._all])),
        accountsByStatus: Object.fromEntries(accountStatuses.map((item) => [item.status, item._count._all])),
        outboundDeliveriesByStatus: Object.fromEntries(deliveryStatuses.map((item) => [item.status, item._count._all])),
        emailSync: await getEmailSyncMetricsSnapshot(),
      });
    } catch {
      response.status(503).json({ error: "Metrics temporarily unavailable" });
    }
  });

  return router;
}
