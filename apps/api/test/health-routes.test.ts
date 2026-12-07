import assert from "node:assert/strict";
import express from "express";
import type { AddressInfo } from "node:net";
import type { PrismaClient } from "@prisma/client";
import { afterEach, describe, it } from "node:test";
import { createHealthRouter } from "../src/health-routes.js";

const servers: ReturnType<express.Express["listen"]>[] = [];

async function requestWith(prisma: Partial<PrismaClient>, token?: string) {
  const app = express();
  app.use(createHealthRouter(prisma as PrismaClient, token));
  const server = app.listen(0);
  servers.push(server);
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const address = server.address() as AddressInfo;
  return (path: string, authorization?: string) => fetch(`http://127.0.0.1:${address.port}${path}`, {
    headers: authorization ? { authorization } : {},
  });
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  })));
});

describe("health endpoints", () => {
  it("reports liveness without touching the database", async () => {
    const fetchRoute = await requestWith({});
    const response = await fetchRoute("/health/live");
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      status: "ok",
      service: "different-channel-connect-api",
    });
  });

  it("reports database readiness and degrades when the query fails", async () => {
    let calls = 0;
    const healthy = await requestWith({ $queryRawUnsafe: async () => { calls += 1; return [1]; } } as Partial<PrismaClient>);
    const ok = await healthy("/health");
    assert.equal(ok.status, 200);
    assert.equal(calls, 1);
    assert.deepEqual(await ok.json(), {
      status: "ok",
      database: "connected",
      service: "different-channel-connect-api",
    });

    const unhealthy = await requestWith({ $queryRawUnsafe: async () => { throw new Error("database down"); } } as Partial<PrismaClient>);
    const failed = await unhealthy("/health");
    assert.equal(failed.status, 503);
    assert.deepEqual(await failed.json(), { status: "degraded", database: "unavailable" });
  });

  it("hides metrics when no bearer token is configured", async () => {
    const fetchRoute = await requestWith({});
    const response = await fetchRoute("/health/metrics");
    assert.equal(response.status, 404);
    assert.equal(response.headers.get("cache-control"), "no-store");
  });

  it("hides metrics when the configured bearer token is too short", async () => {
    const fetchRoute = await requestWith({}, "short-token");
    const response = await fetchRoute("/health/metrics", "Bearer short-token");
    assert.equal(response.status, 404);
    assert.equal(response.headers.get("cache-control"), "no-store");
  });

  it("rejects missing, malformed, and incorrect metrics credentials", async () => {
    const fetchRoute = await requestWith({}, "test-metrics-token-0123456789abcdef0123456789abcdef");
    for (const response of [
      await fetchRoute("/health/metrics"),
      await fetchRoute("/health/metrics", "Basic a-long-test-secret"),
      await fetchRoute("/health/metrics", "Bearer wrong"),
    ]) {
      assert.equal(response.status, 401);
      assert.equal(response.headers.get("cache-control"), "no-store");
    }
  });

  it("returns only aggregate metrics with no-store caching after authentication", async () => {
    const prisma = {
      providerEvent: {
        count: async () => 7,
        aggregate: async () => ({ _min: { receivedAt: new Date("2026-12-07T00:00:00.000Z") } }),
        groupBy: async () => [
          { provider: "WHATSAPP", _count: { _all: 5 } },
          { provider: "INSTAGRAM", _count: { _all: 2 } },
        ],
      },
      channelAccount: { groupBy: async () => [
        { status: "CONNECTED", _count: { _all: 3 } },
        { status: "RECONNECT_REQUIRED", _count: { _all: 1 } },
      ] },
      outboundDelivery: { groupBy: async () => [
        { status: "SENT", _count: { _all: 9 } },
        { status: "FAILED", _count: { _all: 2 } },
      ] },
    } as unknown as PrismaClient;
    const fetchRoute = await requestWith(prisma, "test-metrics-token-0123456789abcdef0123456789abcdef");
    const response = await fetchRoute("/health/metrics", "Bearer test-metrics-token-0123456789abcdef0123456789abcdef");
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const body = await response.json() as Record<string, unknown>;
    assert.equal(body.pendingWebhookReceipts, 7);
    assert.equal(body.webhookReceiptsOlderThanFiveMinutes, 7);
    assert.equal(body.webhookReceiptsWithProcessingErrors, 7);
    assert.equal(body.oldestPendingWebhookReceivedAt, "2026-12-07T00:00:00.000Z");
    assert.deepEqual(body.pendingWebhookReceiptsByProvider, { WHATSAPP: 5, INSTAGRAM: 2 });
    assert.deepEqual(body.accountsByStatus, { CONNECTED: 3, RECONNECT_REQUIRED: 1 });
    assert.deepEqual(body.outboundDeliveriesByStatus, { SENT: 9, FAILED: 2 });
    assert.equal(typeof body.uptimeSeconds, "number");
    assert.equal(typeof body.emailSync, "object");
    const emailSync = body.emailSync as Record<string, unknown>;
    assert.equal(emailSync.telemetryScope, "process_local");
    assert.equal(typeof emailSync.telemetryWriteFailures, "number");
    for (const field of ["cyclesStarted", "cyclesCompleted", "activeCycles", "accountRunsConsidered", "accountRunsWithoutError", "accountRunFailures", "accountRunsSkippedByLease", "cyclesFailed"]) {
      assert.equal(typeof emailSync[field], "number");
    }
    assert.equal("accountId" in emailSync, false);
    assert.equal("tenantId" in body, false);
    assert.equal("payload" in body, false);
  });

  it("returns 503 when metric aggregation fails", async () => {
    const prisma = {
      providerEvent: {
        count: async () => { throw new Error("database down"); },
        aggregate: async () => ({ _min: { receivedAt: null } }),
        groupBy: async () => [],
      },
      channelAccount: { groupBy: async () => [] },
      outboundDelivery: { groupBy: async () => [] },
    } as unknown as PrismaClient;
    const fetchRoute = await requestWith(prisma, "test-metrics-token-0123456789abcdef0123456789abcdef");
    const response = await fetchRoute("/health/metrics", "Bearer test-metrics-token-0123456789abcdef0123456789abcdef");
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), { error: "Metrics temporarily unavailable" });
  });
});
