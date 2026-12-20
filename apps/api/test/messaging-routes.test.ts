import assert from "node:assert/strict";
import express, { type RequestHandler } from "express";
import type { PrismaClient } from "@prisma/client";
import { createServer, type Server } from "node:http";
import { describe, it } from "node:test";
import type { ProviderAdapter } from "../src/channels/adapter.js";
import { UnipileMessagingAdapter } from "../src/channels/unipile-adapter.js";
import { createMessagingAdapterRegistry } from "../src/channels/messaging-registry.js";
import { createMessagingRouter } from "../src/channels/messaging-routes.js";
import { WhatsAppServiceWindowClosedError } from "../src/channels/whatsapp-messaging-adapter.js";
import { ProviderRateLimitError } from "../src/email/http-response.js";
import { ProviderQuotaUnavailableError } from "../src/security/provider-quota.js";

const authContext = { userId: "user-a", tenantId: "tenant-a", sessionId: "session-a", email: "a@example.test" };

describe("messaging quota identity metadata", () => {
  it("returns 503 without invoking the adapter when Redis quota enforcement is unavailable", async () => {
    let providerReads = 0;
    const previousDsn = process.env.UNIPILE_DSN;
    const previousToken = process.env.UNIPILE_ACCESS_TOKEN;
    process.env.UNIPILE_DSN = "api.unipile.com";
    process.env.UNIPILE_ACCESS_TOKEN = "test-key";
    const prisma = {
      channelAccount: {
        findFirst: async () => ({
          id: "account-a", tenantId: "tenant-a", agentId: "agent-a", provider: "LINKEDIN",
          externalAccountId: "unipile-account-a", status: "CONNECTED", displayName: "Test", emailAddress: null, metadata: {},
        }),
      },
    } as unknown as PrismaClient;
    const registry = createMessagingAdapterRegistry({
      linkedin: (account, capabilities) => new UnipileMessagingAdapter("linkedin", account, capabilities, async () => {
        providerReads += 1;
        return new Response(JSON.stringify({ items: [] }), { status: 200 });
      }),
    }, async () => {
      throw new ProviderQuotaUnavailableError("unipile");
    });
    const auth: RequestHandler = (request, _response, next) => { Object.assign(request, { auth: authContext }); next(); };
    const app = express();
    app.use(createMessagingRouter(prisma, auth, registry));
    const server: Server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const response = await fetch("http://127.0.0.1:" + address.port + "/agents/agent-a/channels/account-a/conversations");
      assert.equal(response.status, 503);
      assert.equal(providerReads, 0);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      if (previousDsn === undefined) delete process.env.UNIPILE_DSN; else process.env.UNIPILE_DSN = previousDsn;
      if (previousToken === undefined) delete process.env.UNIPILE_ACCESS_TOKEN; else process.env.UNIPILE_ACCESS_TOKEN = previousToken;
    }
  });

  it("passes trusted database tenant and account identities after provider metadata", async () => {
    let receivedMetadata: Record<string, unknown> | undefined;
    const prisma = {
      channelAccount: {
        findFirst: async () => ({
          id: "account-a", tenantId: "tenant-a", agentId: "agent-a", provider: "WHATSAPP",
          externalAccountId: "phone-number-a", status: "CONNECTED", displayName: "Test", emailAddress: null,
          metadata: { tenantId: "untrusted-tenant", channelAccountId: "untrusted-account", custom: "keep" },
        }),
      },
    } as unknown as PrismaClient;
    const adapter = {
      provider: "whatsapp",
      getCapabilities: () => ["list_conversations"],
      listAccounts: async () => [],
      listConversations: async (input: { account: { metadata?: Record<string, unknown> } }) => {
        receivedMetadata = input.account.metadata;
        return { items: [] };
      },
      listMessages: async () => ({ items: [] }),
      sendMessage: async () => ({ externalMessageId: "sent", acceptedAt: new Date() }),
    } as unknown as ProviderAdapter;
    const registry = createMessagingAdapterRegistry({ whatsapp: () => adapter });
    const auth: RequestHandler = (request, _response, next) => { Object.assign(request, { auth: authContext }); next(); };
    const app = express();
    app.use(createMessagingRouter(prisma, auth, registry));
    const server: Server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const response = await fetch("http://127.0.0.1:" + address.port + "/agents/agent-a/channels/account-a/conversations");
      assert.equal(response.status, 200);
      assert.deepEqual(receivedMetadata, {
        tenantId: "tenant-a", channelAccountId: "account-a", custom: "keep",
      });
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});

describe("WhatsApp early delivery-status reconciliation", () => {
  it("persists the early receipt timestamp when the send route creates the local message", async () => {
    const earlyTimestamp = new Date("2026-10-09T09:00:00.000Z");
    let messageUpdate: Record<string, unknown> | undefined;
    const messageUpdates: Array<Record<string, unknown>> = [];
    const deliveryUpdates: Array<Record<string, unknown>> = [];
    const prisma = {
      channelAccount: {
        findFirst: async () => ({
          id: "account-a",
          tenantId: "tenant-a",
          agentId: "agent-a",
          provider: "WHATSAPP",
          externalAccountId: "phone-number-a",
          status: "CONNECTED",
          displayName: "Test WhatsApp",
          emailAddress: null,
          metadata: {},
        }),
      },
      outboundDelivery: {
        findUnique: async () => null,
        create: async () => ({}),
        updateMany: async (args: Record<string, unknown>) => {
          deliveryUpdates.push(args);
          return { count: 1 };
        },
      },
      conversation: {
        upsert: async () => ({ id: "conversation-a" }),
      },
      message: {
        upsert: async () => ({
          id: "message-a",
          metadata: { custom: "preserve" },
          statusUpdatedAt: null,
        }),
        updateMany: async (args: Record<string, unknown>) => {
          messageUpdate = args;
          messageUpdates.push(args);
          return { count: 1 };
        },
      },
      providerEvent: {
        findMany: async () => [
          {
            payload: { status: "read", timestamp: earlyTimestamp.toISOString() },
            receivedAt: new Date("2026-10-09T09:00:02.000Z"),
          },
          {
            payload: { status: "sent", timestamp: earlyTimestamp.toISOString() },
            receivedAt: new Date("2026-10-09T09:00:01.000Z"),
          },
        ],
      },
    } as unknown as PrismaClient;
    const adapter = {
      provider: "whatsapp",
      getCapabilities: () => ["send_messages"],
      listAccounts: async () => [],
      listConversations: async () => ({ items: [] }),
      listMessages: async () => ({ items: [] }),
      sendMessage: async () => ({
        externalMessageId: "wamid.early-status",
        acceptedAt: new Date("2026-10-09T08:59:00.000Z"),
      }),
    } as unknown as ProviderAdapter;
    const registry = createMessagingAdapterRegistry({ whatsapp: () => adapter });
    const auth: RequestHandler = (request, _response, next) => {
      Object.assign(request, { auth: authContext });
      next();
    };
    const app = express();
    app.use(express.json());
    app.use(createMessagingRouter(prisma, auth, registry));
    const server: Server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const response = await fetch(
        `http://127.0.0.1:${address.port}/agents/agent-a/channels/account-a/conversations/15551234567/messages`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: "hello", idempotencyKey: "idempotency-123" }),
        },
      );
      assert.equal(response.status, 202);
      assert.deepEqual((messageUpdate?.where as Record<string, unknown>)?.OR, [
        { statusUpdatedAt: null },
        { statusUpdatedAt: { lt: earlyTimestamp } },
        {
          statusUpdatedAt: earlyTimestamp,
          providerStatus: { in: ["sent", "SENT", "delivered", "DELIVERED", "read", "READ"] },
        },
      ]);
      const data = messageUpdate?.data as Record<string, unknown>;
      assert.equal(messageUpdates.length, 2);
      assert.deepEqual(messageUpdates.map((update) => (update.data as Record<string, unknown>).providerStatus), ["sent", "read"]);
      assert.equal(data.providerStatus, "read");
      assert.equal((data.statusUpdatedAt as Date).getTime(), earlyTimestamp.getTime());
      assert.deepEqual(data.metadata, {
        custom: "preserve",
        providerStatus: "read",
        statusUpdatedAt: earlyTimestamp.toISOString(),
      });
      const earlyDeliveryUpdate = deliveryUpdates.find((update) =>
        (update.data as Record<string, unknown>)?.status === "read"
      );
      assert.ok(earlyDeliveryUpdate);
      assert.equal(
        ((earlyDeliveryUpdate.data as Record<string, unknown>).statusUpdatedAt as Date).getTime(),
        earlyTimestamp.getTime(),
      );
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});


describe("Outbound delivery acceptance recovery", () => {
  it("keeps a provider-accepted send non-retryable when local message persistence fails", async () => {
    const deliveryUpdates: Array<Record<string, unknown>> = [];
    let sendCalls = 0;
    const prisma = {
      channelAccount: {
        findFirst: async () => ({
          id: "account-a",
          tenantId: "tenant-a",
          agentId: "agent-a",
          provider: "WHATSAPP",
          externalAccountId: "phone-number-a",
          status: "CONNECTED",
          displayName: "Test WhatsApp",
          emailAddress: null,
          metadata: {},
        }),
      },
      outboundDelivery: {
        findUnique: async () => null,
        create: async () => ({}),
        updateMany: async (args: Record<string, unknown>) => {
          deliveryUpdates.push(args);
          return { count: 1 };
        },
      },
      conversation: {
        upsert: async () => { throw new Error("database write failed after provider acceptance"); },
      },
    } as unknown as PrismaClient;
    const adapter = {
      provider: "whatsapp",
      getCapabilities: () => ["send_messages"],
      listAccounts: async () => [],
      listConversations: async () => ({ items: [] }),
      listMessages: async () => ({ items: [] }),
      sendMessage: async () => {
        sendCalls += 1;
        return {
          externalMessageId: "wamid.accepted-before-db-error",
          acceptedAt: new Date("2026-12-17T10:00:00.000Z"),
        };
      },
    } as unknown as ProviderAdapter;
    const registry = createMessagingAdapterRegistry({ whatsapp: () => adapter });
    const auth: RequestHandler = (request, _response, next) => {
      Object.assign(request, { auth: authContext });
      next();
    };
    const app = express();
    app.use(express.json());
    app.use(createMessagingRouter(prisma, auth, registry));
    const server: Server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const response = await fetch(
        `http://127.0.0.1:${address.port}/agents/agent-a/channels/account-a/conversations/15551234567/messages`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: "hello", idempotencyKey: "accepted-send-123" }),
        },
      );
      assert.equal(response.status, 502);
      assert.deepEqual(await response.json(), { error: "Message delivery failed" });
      assert.equal(sendCalls, 1);
      assert.equal(deliveryUpdates.length, 2);
      assert.deepEqual(deliveryUpdates[0].data, {
        externalMessageId: "wamid.accepted-before-db-error",
      });
      assert.deepEqual(deliveryUpdates[1].data, {
        externalMessageId: "wamid.accepted-before-db-error",
        errorCode: "LOCAL_PERSISTENCE_PENDING",
      });
      assert.equal((deliveryUpdates[1].where as Record<string, unknown>).status, "PROCESSING");
      assert.equal("status" in (deliveryUpdates[1].data as Record<string, unknown>), false);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});


describe("Outbound delivery idempotency after provider acceptance", () => {
  it("does not resend a provider-accepted message when its delivery status is failed", async () => {
    let sendCalls = 0;
    let reservationUpdates = 0;
    const prisma = {
      channelAccount: {
        findFirst: async () => ({
          id: "account-a",
          tenantId: "tenant-a",
          agentId: "agent-a",
          provider: "WHATSAPP",
          externalAccountId: "phone-number-a",
          status: "CONNECTED",
          displayName: "Test WhatsApp",
          emailAddress: null,
          metadata: {},
        }),
      },
      outboundDelivery: {
        findUnique: async () => ({
          id: "delivery-a",
          status: "FAILED",
          externalMessageId: "wamid.provider-accepted",
        }),
        updateMany: async () => { reservationUpdates += 1; return { count: 1 }; },
      },
    } as unknown as PrismaClient;
    const adapter = {
      provider: "whatsapp",
      getCapabilities: () => ["send_messages"],
      listAccounts: async () => [],
      listConversations: async () => ({ items: [] }),
      listMessages: async () => ({ items: [] }),
      sendMessage: async () => {
        sendCalls += 1;
        return { externalMessageId: "wamid.unexpected-second-send", acceptedAt: new Date() };
      },
    } as unknown as ProviderAdapter;
    const registry = createMessagingAdapterRegistry({ whatsapp: () => adapter });
    const auth: RequestHandler = (request, _response, next) => {
      Object.assign(request, { auth: authContext });
      next();
    };
    const app = express();
    app.use(express.json());
    app.use(createMessagingRouter(prisma, auth, registry));
    const server: Server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const response = await fetch(
        `http://127.0.0.1:${address.port}/agents/agent-a/channels/account-a/conversations/15551234567/messages`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: "hello", idempotencyKey: "accepted-failed-123" }),
        },
      );
      assert.equal(response.status, 409);
      assert.deepEqual(await response.json(), {
        error: "The provider already accepted this idempotency key; use a new key for a new send attempt",
      });
      assert.equal(sendCalls, 0);
      assert.equal(reservationUpdates, 0);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});


describe("Outbound delivery ambiguous provider outcomes", () => {
  it("keeps a timed-out send non-retryable because the provider may have accepted it", async () => {
    const deliveryUpdates: Array<Record<string, unknown>> = [];
    let sendCalls = 0;
    const prisma = {
      channelAccount: {
        findFirst: async () => ({
          id: "account-a",
          tenantId: "tenant-a",
          agentId: "agent-a",
          provider: "WHATSAPP",
          externalAccountId: "phone-number-a",
          status: "CONNECTED",
          displayName: "Test WhatsApp",
          emailAddress: null,
          metadata: {},
        }),
      },
      outboundDelivery: {
        findUnique: async () => null,
        create: async () => ({}),
        updateMany: async (args: Record<string, unknown>) => {
          deliveryUpdates.push(args);
          return { count: 1 };
        },
      },
    } as unknown as PrismaClient;
    const adapter = {
      provider: "whatsapp",
      getCapabilities: () => ["send_messages"],
      listAccounts: async () => [],
      listConversations: async () => ({ items: [] }),
      listMessages: async () => ({ items: [] }),
      sendMessage: async () => {
        sendCalls += 1;
        throw new TypeError("fetch failed: connection reset after request was sent");
      },
    } as unknown as ProviderAdapter;
    const registry = createMessagingAdapterRegistry({ whatsapp: () => adapter });
    const auth: RequestHandler = (request, _response, next) => {
      Object.assign(request, { auth: authContext });
      next();
    };
    const app = express();
    app.use(express.json());
    app.use(createMessagingRouter(prisma, auth, registry));
    const server: Server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const response = await fetch(
        `http://127.0.0.1:${address.port}/agents/agent-a/channels/account-a/conversations/15551234567/messages`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: "hello", idempotencyKey: "ambiguous-send-123" }),
        },
      );
      assert.equal(response.status, 502);
      assert.deepEqual(await response.json(), { error: "Message delivery failed" });
      assert.equal(sendCalls, 1);
      assert.equal(deliveryUpdates.length, 1);
      assert.deepEqual(deliveryUpdates[0].data, { errorCode: "PROVIDER_OUTCOME_UNKNOWN" });
      assert.deepEqual(deliveryUpdates[0].where, {
        channelAccountId: "account-a",
        idempotencyKey: "ambiguous-send-123",
        status: "PROCESSING",
      });
      assert.equal("status" in (deliveryUpdates[0].data as Record<string, unknown>), false);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});


describe("Outbound provider rate-limit retries", () => {
  it("persists a provider Retry-After and returns a 429 without treating it as ambiguous", async () => {
    const updates: Array<Record<string, unknown>> = [];
    let sendCalls = 0;
    const prisma = {
      channelAccount: { findFirst: async () => ({
        id: "account-a", tenantId: "tenant-a", agentId: "agent-a", provider: "WHATSAPP",
        externalAccountId: "phone-number-a", status: "CONNECTED", displayName: "Test WhatsApp",
        emailAddress: null, metadata: {},
      }) },
      outboundDelivery: {
        findUnique: async () => null,
        create: async () => ({}),
        updateMany: async (args: Record<string, unknown>) => { updates.push(args); return { count: 1 }; },
      },
    } as unknown as PrismaClient;
    const adapter = {
      provider: "whatsapp",
      getCapabilities: () => ["send_messages"],
      listAccounts: async () => [],
      listConversations: async () => ({ items: [] }),
      listMessages: async () => ({ items: [] }),
      sendMessage: async () => {
        sendCalls += 1;
        throw new ProviderRateLimitError("WhatsApp", "30", "Too many requests");
      },
    } as unknown as ProviderAdapter;
    const registry = createMessagingAdapterRegistry({ whatsapp: () => adapter });
    const auth: RequestHandler = (request, _response, next) => { Object.assign(request, { auth: authContext }); next(); };
    const app = express();
    app.use(express.json());
    app.use(createMessagingRouter(prisma, auth, registry));
    const server: Server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const response = await fetch(`http://127.0.0.1:${address.port}/agents/agent-a/channels/account-a/conversations/15551234567/messages`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "hello", idempotencyKey: "rate-limit-send-123" }),
      });
      assert.equal(response.status, 429);
      assert.equal(response.headers.get("retry-after"), "30");
      assert.deepEqual(await response.json(), { error: "The messaging provider is rate limiting requests" });
      assert.equal(sendCalls, 1);
      assert.equal(updates.length, 1);
      assert.deepEqual(updates[0]?.data, {
        status: "FAILED", errorCode: "PROVIDER_RATE_LIMITED", retryAfterAt: (updates[0]?.data as Record<string, unknown>).retryAfterAt,
      });
      assert.ok((updates[0]?.data as { retryAfterAt: Date }).retryAfterAt instanceof Date);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("blocks reuse of the same idempotency key until the stored retry time", async () => {
    const retryAfterAt = new Date(Date.now() + 60_000);
    let sendCalls = 0;
    let updateCalls = 0;
    const prisma = {
      channelAccount: { findFirst: async () => ({
        id: "account-a", tenantId: "tenant-a", agentId: "agent-a", provider: "WHATSAPP",
        externalAccountId: "phone-number-a", status: "CONNECTED", displayName: "Test WhatsApp",
        emailAddress: null, metadata: {},
      }) },
      outboundDelivery: {
        findUnique: async () => ({ id: "delivery-a", status: "FAILED", externalMessageId: null, retryAfterAt }),
        updateMany: async () => { updateCalls += 1; return { count: 1 }; },
      },
    } as unknown as PrismaClient;
    const adapter = {
      provider: "whatsapp",
      getCapabilities: () => ["send_messages"],
      listAccounts: async () => [],
      listConversations: async () => ({ items: [] }),
      listMessages: async () => ({ items: [] }),
      sendMessage: async () => { sendCalls += 1; return { externalMessageId: "unexpected", acceptedAt: new Date() }; },
    } as unknown as ProviderAdapter;
    const registry = createMessagingAdapterRegistry({ whatsapp: () => adapter });
    const auth: RequestHandler = (request, _response, next) => { Object.assign(request, { auth: authContext }); next(); };
    const app = express();
    app.use(express.json());
    app.use(createMessagingRouter(prisma, auth, registry));
    const server: Server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const response = await fetch(`http://127.0.0.1:${address.port}/agents/agent-a/channels/account-a/conversations/15551234567/messages`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "hello", idempotencyKey: "rate-limit-wait-123" }),
      });
      assert.equal(response.status, 429);
      assert.ok(Number(response.headers.get("retry-after")) >= 1);
      assert.equal(sendCalls, 0);
      assert.equal(updateCalls, 0);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});


describe("WhatsApp service-window send rejection", () => {
  it("returns a clear 422 and marks the pre-provider reservation failed", async () => {
    const updates: Array<Record<string, unknown>> = [];
    let sendCalls = 0;
    const prisma = {
      channelAccount: { findFirst: async () => ({
        id: "account-a", tenantId: "tenant-a", agentId: "agent-a", provider: "WHATSAPP",
        externalAccountId: "phone-number-a", status: "CONNECTED", displayName: "Test WhatsApp",
        emailAddress: null, metadata: {},
      }) },
      outboundDelivery: {
        findUnique: async () => null,
        create: async () => ({}),
        updateMany: async (args: Record<string, unknown>) => { updates.push(args); return { count: 1 }; },
      },
    } as unknown as PrismaClient;
    const adapter = {
      provider: "whatsapp",
      getCapabilities: () => ["send_messages"],
      listAccounts: async () => [],
      listConversations: async () => ({ items: [] }),
      listMessages: async () => ({ items: [] }),
      sendMessage: async () => { sendCalls += 1; throw new WhatsAppServiceWindowClosedError(); },
    } as unknown as ProviderAdapter;
    const registry = createMessagingAdapterRegistry({ whatsapp: () => adapter });
    const auth: RequestHandler = (request, _response, next) => { Object.assign(request, { auth: authContext }); next(); };
    const app = express();
    app.use(express.json());
    app.use(createMessagingRouter(prisma, auth, registry));
    const server: Server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const response = await fetch(`http://127.0.0.1:${address.port}/agents/agent-a/channels/account-a/conversations/15551234567/messages`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "hello", idempotencyKey: "service-window-test-123" }),
      });
      assert.equal(response.status, 422);
      assert.deepEqual(await response.json(), {
        error: "This free-form WhatsApp message is outside the customer-service window. Approved template sending is not available yet.",
      });
      assert.equal(sendCalls, 1);
      assert.equal(updates.length, 1);
      assert.deepEqual(updates[0]?.data, {
        status: "FAILED", errorCode: "WHATSAPP_SERVICE_WINDOW_CLOSED", retryAfterAt: null,
      });
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});
