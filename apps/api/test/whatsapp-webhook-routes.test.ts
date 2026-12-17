import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import express from "express";
import type { PrismaClient } from "@prisma/client";
import { createServer, type Server } from "node:http";
import { afterEach, describe, it } from "node:test";
import { createWhatsAppWebhookRouter } from "../src/channels/whatsapp-webhook-routes.js";
import { recoverUnprocessedWhatsAppWebhooks } from "../src/channels/whatsapp-webhook-recovery.js";

const originalAppSecret = process.env.META_APP_SECRET;
afterEach(() => {
  if (originalAppSecret === undefined) delete process.env.META_APP_SECRET;
  else process.env.META_APP_SECRET = originalAppSecret;
});

async function withServer(prisma: PrismaClient, run: (baseUrl: string) => Promise<void>) {
  const app = express();
  app.use("/api/v1", createWhatsAppWebhookRouter(prisma));
  const server: Server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

describe("WhatsApp webhook HTTP boundary", () => {
  it("rejects an invalid raw-body signature before looking up an account", async () => {
    process.env.META_APP_SECRET = "test-meta-secret";
    let accountLookups = 0;
    const prisma = {
      channelAccount: {
        findFirst: async () => { accountLookups += 1; throw new Error("must not query"); },
      },
    } as unknown as PrismaClient;
    const rawBody = JSON.stringify({ entry: [] });
    await withServer(prisma, async (baseUrl) => {
      const response = await fetch(baseUrl + "/api/v1/webhooks/whatsapp", {
        method: "POST",
        headers: { "content-type": "application/json", "x-hub-signature-256": "sha256=" + "0".repeat(64) },
        body: rawBody,
      });
      assert.equal(response.status, 401);
      assert.deepEqual(await response.json(), { error: "Invalid Meta webhook signature" });
      assert.equal(accountLookups, 0);
    });
  });

  it("acknowledges a replayed delivery-status receipt without applying the status twice", async () => {
    process.env.META_APP_SECRET = "test-meta-secret";
    let transactionCalls = 0;
    const prisma = {
      channelAccount: {
        findFirst: async () => ({ id: "account-1" }),
      },
      providerEvent: {
        create: async () => { throw Object.assign(new Error("unique receipt already exists"), { code: "P2002" }); },
      },
      $transaction: async () => { transactionCalls += 1; throw new Error("duplicate status must not be applied"); },
    } as unknown as PrismaClient;
    const payload = {
      object: "whatsapp_business_account",
      entry: [{
        changes: [{
          field: "messages",
          value: {
            metadata: { phone_number_id: "phone-number-123" },
            statuses: [{
              id: "wamid.delivery-status-1",
              status: "delivered",
              timestamp: "1760000000",
              recipient_id: "15551234567",
            }],
          },
        }],
      }],
    };
    const rawBody = JSON.stringify(payload);
    const signature = "sha256=" + createHmac("sha256", process.env.META_APP_SECRET).update(rawBody).digest("hex");
    await withServer(prisma, async (baseUrl) => {
      const response = await fetch(baseUrl + "/api/v1/webhooks/whatsapp", {
        method: "POST",
        headers: { "content-type": "application/json", "x-hub-signature-256": signature },
        body: rawBody,
      });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { received: true, processed: 0, duplicates: 1 });
      assert.equal(transactionCalls, 0);
    });
  });


  it("does not let an older delivery-status callback overwrite a newer status", async () => {
    process.env.META_APP_SECRET = "test-meta-secret";
    let messageUpdates = 0;
    let deliveryUpdateArgs: Record<string, unknown> | undefined;
    const prisma = {
      channelAccount: { findFirst: async () => ({ id: "account-1" }) },
      providerEvent: {
        create: async () => ({ id: "event-1" }),
        update: async () => ({}),
      },
      $transaction: async (callback: (tx: unknown) => Promise<void>) => callback({
        conversation: { findUnique: async () => ({ id: "conversation-1" }) },
        message: {
          findFirst: async () => ({ metadata: { providerStatus: "read", statusUpdatedAt: "2025-10-09T09:00:00.000Z", custom: "preserve" }, statusUpdatedAt: new Date("2025-10-09T09:00:00.000Z") }),
          updateMany: async () => { messageUpdates += 1; return { count: 1 }; },
        },
        outboundDelivery: {
          updateMany: async (args: Record<string, unknown>) => { deliveryUpdateArgs = args; return { count: 0 }; },
        },
        providerEvent: { update: async () => ({}) },
      }),
    } as unknown as PrismaClient;
    const payload = {
      object: "whatsapp_business_account",
      entry: [{
        changes: [{
          field: "messages",
          value: {
            metadata: { phone_number_id: "phone-number-123" },
            statuses: [{
              id: "wamid.delivery-status-old",
              status: "delivered",
              timestamp: "1760000000",
              recipient_id: "15551234567",
            }],
          },
        }],
      }],
    };
    const rawBody = JSON.stringify(payload);
    const signature = "sha256=" + createHmac("sha256", process.env.META_APP_SECRET).update(rawBody).digest("hex");
    await withServer(prisma, async (baseUrl) => {
      const response = await fetch(baseUrl + "/api/v1/webhooks/whatsapp", {
        method: "POST",
        headers: { "content-type": "application/json", "x-hub-signature-256": signature },
        body: rawBody,
      });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { received: true, processed: 1, duplicates: 0 });
      assert.equal(messageUpdates, 0);
      assert.deepEqual((deliveryUpdateArgs?.where as Record<string, unknown>)?.OR, [
        { statusUpdatedAt: null },
        { statusUpdatedAt: { lt: new Date(1760000000000) } },
        {
          statusUpdatedAt: new Date(1760000000000),
          status: { in: ["sent", "SENT", "delivered", "DELIVERED"] },
        },
      ]);
    });
  });

  it("uses a database timestamp predicate when applying a newer message status", async () => {
    process.env.META_APP_SECRET = "test-meta-secret";
    let messageUpdateArgs: Record<string, unknown> | undefined;
    const prisma = {
      channelAccount: { findFirst: async () => ({ id: "account-1" }) },
      providerEvent: { create: async () => ({ id: "event-1" }) },
      $transaction: async (callback: (tx: unknown) => Promise<void>) => callback({
        conversation: { findUnique: async () => ({ id: "conversation-1" }) },
        message: {
          findFirst: async () => ({
            metadata: { providerStatus: "sent", statusUpdatedAt: "2025-10-09T08:00:00.000Z", custom: "preserve" },
            statusUpdatedAt: new Date("2025-10-09T08:00:00.000Z"),
          }),
          updateMany: async (args: Record<string, unknown>) => { messageUpdateArgs = args; return { count: 1 }; },
        },
        outboundDelivery: { updateMany: async () => ({ count: 1 }) },
        providerEvent: { update: async () => ({}) },
      }),
    } as unknown as PrismaClient;
    const payload = {
      object: "whatsapp_business_account",
      entry: [{
        changes: [{
          field: "messages",
          value: {
            metadata: { phone_number_id: "phone-number-123" },
            statuses: [{
              id: "wamid.delivery-status-new",
              status: "delivered",
              timestamp: "1760000000",
              recipient_id: "15551234567",
            }],
          },
        }],
      }],
    };
    const rawBody = JSON.stringify(payload);
    const signature = "sha256=" + createHmac("sha256", process.env.META_APP_SECRET).update(rawBody).digest("hex");
    await withServer(prisma, async (baseUrl) => {
      const response = await fetch(baseUrl + "/api/v1/webhooks/whatsapp", {
        method: "POST",
        headers: { "content-type": "application/json", "x-hub-signature-256": signature },
        body: rawBody,
      });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { received: true, processed: 1, duplicates: 0 });
      assert.deepEqual((messageUpdateArgs?.where as Record<string, unknown>)?.OR, [
        { statusUpdatedAt: null },
        { statusUpdatedAt: { lt: new Date(1760000000000) } },
        {
          statusUpdatedAt: new Date(1760000000000),
          providerStatus: { in: ["sent", "SENT", "delivered", "DELIVERED"] },
        },
      ]);
      assert.equal((messageUpdateArgs?.data as Record<string, unknown>)?.statusUpdatedAt instanceof Date, true);
    });
  });

  it("uses the signed payload phone-number ID to select only a connected WhatsApp account", async () => {
    process.env.META_APP_SECRET = "test-meta-secret";
    let lookup: Record<string, unknown> | undefined;
    const prisma = {
      channelAccount: {
        findFirst: async (args: { where: Record<string, unknown> }) => {
          lookup = args.where;
          return null;
        },
      },
    } as unknown as PrismaClient;
    const payload = {
      object: "whatsapp_business_account",
      entry: [{
        changes: [{
          field: "messages",
          value: {
            metadata: { phone_number_id: "phone-number-123" },
            contacts: [{ wa_id: "15551234567", profile: { name: "Test Contact" } }],
            messages: [{
              id: "wamid.test-message",
              from: "15551234567",
              timestamp: "1760000000",
              type: "text",
              text: { body: "hello" },
            }],
          },
        }],
      }],
    };
    const rawBody = JSON.stringify(payload);
    const signature = "sha256=" + createHmac("sha256", process.env.META_APP_SECRET).update(rawBody).digest("hex");
    await withServer(prisma, async (baseUrl) => {
      const response = await fetch(baseUrl + "/api/v1/webhooks/whatsapp", {
        method: "POST",
        headers: { "content-type": "application/json", "x-hub-signature-256": signature },
        body: rawBody,
      });
      assert.equal(response.status, 503);
      assert.deepEqual(await response.json(), { error: "WhatsApp phone number is not connected yet" });
      assert.deepEqual(lookup, {
        provider: "WHATSAPP",
        externalAccountId: "phone-number-123",
        status: "CONNECTED",
      });
    });
  });
});

describe("WhatsApp webhook recovery query isolation", () => {

  it("does not let a recovered stale status overwrite newer message or delivery state", async () => {
    const incomingTimestamp = new Date("2025-10-09T08:53:20.000Z");
    const newerTimestamp = new Date("2025-10-09T09:00:00.000Z");
    let queryArgs: Record<string, unknown> | undefined;
    let messageUpdateCalls = 0;
    let deliveryUpdateArgs: Record<string, unknown> | undefined;
    const prisma = {
      providerEvent: {
        count: async () => 250,
        findMany: async (args: Record<string, unknown>) => {
          queryArgs = args;
          return [{
          id: "receipt-1",
          channelAccountId: "account-1",
          eventType: "message.status",
          payload: {
            externalMessageId: "wamid.recovered-status",
            recipient: "15551234567",
            status: "delivered",
            timestamp: incomingTimestamp.toISOString(),
            errorCode: "E1",
          },
          receivedAt: new Date("2025-10-09T08:54:00.000Z"),
        }];
        },
        updateMany: async () => ({ count: 1 }),
      },
      $transaction: async (callback: (tx: unknown) => Promise<void>) => callback({
        channelAccount: { findFirst: async () => ({ id: "account-1" }) },
        conversation: { findUnique: async () => ({ id: "conversation-1" }) },
        message: {
          findFirst: async () => ({
            metadata: { providerStatus: "read", statusUpdatedAt: newerTimestamp.toISOString(), keep: "metadata" },
            statusUpdatedAt: newerTimestamp,
          }),
          updateMany: async () => { messageUpdateCalls += 1; return { count: 1 }; },
        },
        outboundDelivery: {
          updateMany: async (args: Record<string, unknown>) => {
            deliveryUpdateArgs = args;
            return { count: 0 };
          },
        },
        providerEvent: { update: async () => ({}) },
      }),
    } as unknown as PrismaClient;
    const result = await recoverUnprocessedWhatsAppWebhooks(prisma, {
      minimumAgeMs: 0,
      now: () => new Date("2026-01-01T00:00:00.000Z"),
    });
    assert.deepEqual(result, { examined: 1, recovered: 1, failed: 0 });
    assert.equal(queryArgs?.skip, (Math.floor(new Date("2026-01-01T00:00:00.000Z").getTime() / 30_000) * 25) % 250);
    assert.equal(messageUpdateCalls, 0);
    assert.deepEqual((deliveryUpdateArgs?.where as Record<string, unknown>)?.OR, [
      { statusUpdatedAt: null },
      { statusUpdatedAt: { lt: incomingTimestamp } },
      {
        statusUpdatedAt: incomingTimestamp,
        status: { in: ["sent", "SENT", "delivered", "DELIVERED"] },
      },
    ]);
    assert.equal(((deliveryUpdateArgs?.data as Record<string, unknown>)?.statusUpdatedAt as Date).getTime(), incomingTimestamp.getTime());
  });

  it("selects only native WhatsApp receipt event types", async () => {
    let query: Record<string, unknown> | undefined;
    const prisma = {
      providerEvent: {
        count: async () => 1,
        findMany: async (args: Record<string, unknown>) => { query = args; return []; },
      },
    } as unknown as PrismaClient;
    const result = await recoverUnprocessedWhatsAppWebhooks(prisma);
    assert.deepEqual(result, { examined: 0, recovered: 0, failed: 0 });
    assert.deepEqual((query?.where as Record<string, unknown>)?.eventType, {
      in: ["message.received", "message.status"],
    });
  });
});

describe("WhatsApp webhook request size boundary", () => {
  it("rejects a payload larger than the raw-body limit before signature verification or account lookup", async () => {
    let accountLookups = 0;
    const prisma = {
      channelAccount: { findFirst: async () => { accountLookups += 1; return null; } },
    } as unknown as PrismaClient;
    await withServer(prisma, async (baseUrl) => {
      const response = await fetch(baseUrl + "/api/v1/webhooks/whatsapp", {
        method: "POST",
        headers: { "content-type": "application/json", "x-hub-signature-256": "sha256=" + "0".repeat(64) },
        body: "x".repeat(2 * 1024 * 1024 + 1),
      });
      assert.equal(response.status, 413);
      assert.equal(accountLookups, 0);
    });
  });
});
