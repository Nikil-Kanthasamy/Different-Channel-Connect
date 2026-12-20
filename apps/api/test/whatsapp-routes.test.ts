import assert from "node:assert/strict";
import express, { type RequestHandler } from "express";
import type { PrismaClient } from "@prisma/client";
import { createServer, type Server } from "node:http";
import { afterEach, describe, it } from "node:test";
import { createWhatsAppRouter } from "../src/channels/whatsapp-routes.js";
import { ProviderRateLimitError } from "../src/email/http-response.js";

const originalGraphVersion = process.env.WHATSAPP_GRAPH_API_VERSION;
const originalEncryptionKey = process.env.TOKEN_ENCRYPTION_KEY;
const originalEncryptionKeyId = process.env.TOKEN_ENCRYPTION_KEY_ID;

afterEach(() => {
  if (originalGraphVersion === undefined) delete process.env.WHATSAPP_GRAPH_API_VERSION;
  else process.env.WHATSAPP_GRAPH_API_VERSION = originalGraphVersion;
  if (originalEncryptionKey === undefined) delete process.env.TOKEN_ENCRYPTION_KEY;
  else process.env.TOKEN_ENCRYPTION_KEY = originalEncryptionKey;
  if (originalEncryptionKeyId === undefined) delete process.env.TOKEN_ENCRYPTION_KEY_ID;
  else process.env.TOKEN_ENCRYPTION_KEY_ID = originalEncryptionKeyId;
});

describe("WhatsApp connection verification", () => {
  it("uses a bounded non-redirecting Meta request and restores capabilities on reconnect", async () => {
    process.env.WHATSAPP_GRAPH_API_VERSION = "v23.0";
    process.env.TOKEN_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString("base64");
    process.env.TOKEN_ENCRYPTION_KEY_ID = "test-key";

    let verificationInit: RequestInit | undefined;
    let accountUpdate: Record<string, unknown> | undefined;
    let credentialUpsert: Record<string, unknown> | undefined;
    let providerFetchCount = 0;
    const quotaOperations: Array<{ operation: string; account: string }> = [];
    const transactionOrder: string[] = [];
    let acquiredLockKey: string | undefined;
    const prisma = {
      agent: { findFirst: async () => ({ id: "agent-a" }) },
      channelAccount: {
        findUnique: async () => ({
          id: "account-a", tenantId: "tenant-a", agentId: "agent-a", status: "DISCONNECTED",
        }),
      },
      $transaction: async (callback: (tx: unknown) => Promise<unknown>) => callback({
        $queryRawUnsafe: async (_query: string, lockKey: string) => {
          transactionOrder.push("lock");
          acquiredLockKey = lockKey;
          return [];
        },
        channelAccount: {
          findUnique: async () => ({ status: "DISCONNECTED" }),
          count: async () => { transactionOrder.push("capacity-count"); return 0; },
          update: async (args: { data: Record<string, unknown> }) => {
            accountUpdate = args.data;
            return { id: "account-a", displayName: "Verified Business", status: "CONNECTED" };
          },
        },
        encryptedCredential: {
          upsert: async (args: Record<string, unknown>) => { credentialUpsert = args; return {}; },
        },
        auditLog: { create: async () => ({}) },
      }),
    } as unknown as PrismaClient;
    const auth: RequestHandler = (request, _response, next) => {
      request.auth = {
        tenantId: "tenant-a", userId: "user-a", sessionId: "session-a", email: "a@example.test",
      };
      next();
    };
    const app = express();
    app.use(express.json());
    app.use(createWhatsAppRouter(prisma, auth, async (input, init) => {
      providerFetchCount += 1;
      verificationInit = init;
      if (providerFetchCount === 1) {
        assert.equal(String(input), "https://graph.facebook.com/v23.0/123456789?fields=id%2Cdisplay_phone_number%2Cverified_name");
        return new Response(JSON.stringify({
          id: "123456789", display_phone_number: "+1 555 0100", verified_name: "Verified Business",
        }), { status: 200 });
      }
      if (providerFetchCount === 2) {
        assert.equal(String(input), "https://graph.facebook.com/v23.0/987654321/phone_numbers?fields=id&limit=100");
        return new Response(JSON.stringify({
          data: [{ id: "999999999" }],
          paging: { cursors: { after: "opaque-cursor-2" }, next: "https://attacker.invalid/steal-token" },
        }), { status: 200 });
      }
      if (providerFetchCount === 3) {
        assert.equal(String(input), "https://graph.facebook.com/v23.0/987654321/phone_numbers?fields=id&limit=100&after=opaque-cursor-2");
        return new Response(JSON.stringify({ data: [{ id: "123456789" }] }), { status: 200 });
      }
      assert.equal(String(input), "https://graph.facebook.com/v23.0/987654321?fields=id%2Cwhatsapp_business_manager_messaging_limit");
      return new Response(JSON.stringify({
        id: "987654321", whatsapp_business_manager_messaging_limit: "TIER_2K",
      }), { status: 200 });
    }, async (operation, identity) => {
      quotaOperations.push({ operation, account: identity.account });
    }));

    const server: Server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const response = await fetch(`http://127.0.0.1:${address.port}/agents/agent-a/providers/whatsapp/connect`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          phoneNumberId: "123456789",
          businessAccountId: "987654321",
          accessToken: "test-whatsapp-access-token-long-enough",
        }),
      });
      assert.equal(response.status, 201);
      assert.equal(providerFetchCount, 4);
      assert.deepEqual(quotaOperations, [
        { operation: "phone_number.profile", account: "123456789" },
        { operation: "waba.phone_numbers", account: "987654321" },
        { operation: "waba.phone_numbers", account: "987654321" },
        { operation: "waba.details", account: "987654321" },
      ]);
      const savedMetadata = accountUpdate?.metadata as Record<string, unknown>;
      assert.equal(savedMetadata.verifiedBusinessAccountId, "987654321");
      assert.equal(savedMetadata.verifiedWabaMessagingLimit, "TIER_2K");
      assert.equal(typeof savedMetadata.verifiedWabaMessagingLimitRetrievedAt, "string");
      assert.equal(savedMetadata.displayPhoneNumber, "+1 555 0100");
      assert.equal(acquiredLockKey, "tenant-a:agent-a:whatsapp");
      assert.deepEqual(transactionOrder, ["lock", "capacity-count"]);
      assert.equal(verificationInit?.redirect, "error");
      assert.ok(verificationInit?.signal instanceof AbortSignal);
      assert.equal(verificationInit?.signal?.aborted, false);
      assert.deepEqual(accountUpdate?.capabilities, ["send_messages", "webhooks"]);
      assert.deepEqual((credentialUpsert?.create as Record<string, unknown>)?.scopes, []);
      assert.ok((credentialUpsert?.create as Record<string, unknown>)?.accessTokenCipher);
      assert.equal((credentialUpsert?.create as Record<string, unknown>)?.accessTokenCipher instanceof Uint8Array, true);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("returns a temporary verification error when the Meta request fails", async () => {
    process.env.WHATSAPP_GRAPH_API_VERSION = "v23.0";
    const prisma = {
      agent: { findFirst: async () => ({ id: "agent-a" }) },
    } as unknown as PrismaClient;
    const auth: RequestHandler = (request, _response, next) => {
      request.auth = {
        tenantId: "tenant-a", userId: "user-a", sessionId: "session-a", email: "a@example.test",
      };
      next();
    };
    const app = express();
    app.use(express.json());
    app.use(createWhatsAppRouter(prisma, auth, async () => {
      throw new TypeError("fetch failed");
    }));
    const server: Server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const response = await fetch(`http://127.0.0.1:${address.port}/agents/agent-a/providers/whatsapp/connect`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          phoneNumberId: "123456789",
          accessToken: "test-whatsapp-access-token-long-enough",
        }),
      });
      assert.equal(response.status, 503);
      assert.deepEqual(await response.json(), {
        error: "WhatsApp verification is temporarily unavailable. Please try again.",
      });
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("cancels oversized Meta verification response bodies instead of buffering them", async () => {
    process.env.WHATSAPP_GRAPH_API_VERSION = "v23.0";
    let bodyCancelled = false;
    const prisma = {
      agent: { findFirst: async () => ({ id: "agent-a" }) },
    } as unknown as PrismaClient;
    const auth: RequestHandler = (request, _response, next) => {
      request.auth = {
        tenantId: "tenant-a", userId: "user-a", sessionId: "session-a", email: "a@example.test",
      };
      next();
    };
    const app = express();
    app.use(express.json());
    app.use(createWhatsAppRouter(prisma, auth, async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(JSON.stringify({
          id: "123456789", display_phone_number: "+1 555 0100",
          verified_name: "x".repeat(20 * 1024),
        })));
      },
      cancel() { bodyCancelled = true; },
    }), { status: 200 })));
    const server: Server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const response = await fetch(`http://127.0.0.1:${address.port}/agents/agent-a/providers/whatsapp/connect`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          phoneNumberId: "123456789",
          accessToken: "test-whatsapp-access-token-long-enough",
        }),
      });
      assert.equal(response.status, 503);
      assert.deepEqual(await response.json(), {
        error: "WhatsApp verification is temporarily unavailable. Please try again.",
      });
      assert.equal(bodyCancelled, true);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("rejects a phone number owned by another tenant before opening a write transaction", async () => {
    process.env.WHATSAPP_GRAPH_API_VERSION = "v23.0";
    let transactionCalled = false;
    const prisma = {
      agent: { findFirst: async () => ({ id: "agent-a" }) },
      channelAccount: {
        findUnique: async () => ({
          id: "foreign-account", tenantId: "tenant-b", agentId: "agent-b", status: "CONNECTED",
        }),
      },
      $transaction: async () => {
        transactionCalled = true;
        throw new Error("A foreign account must never be modified");
      },
    } as unknown as PrismaClient;
    const auth: RequestHandler = (request, _response, next) => {
      request.auth = {
        tenantId: "tenant-a", userId: "user-a", sessionId: "session-a", email: "a@example.test",
      };
      next();
    };
    const app = express();
    app.use(express.json());
    app.use(createWhatsAppRouter(prisma, auth, async () =>
      new Response(JSON.stringify({
        id: "123456789", display_phone_number: "+1 555 0100", verified_name: "Verified Business",
      }), { status: 200 }),
    ));
    const server: Server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const response = await fetch(`http://127.0.0.1:${address.port}/agents/agent-a/providers/whatsapp/connect`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          phoneNumberId: "123456789",
          accessToken: "test-whatsapp-access-token-long-enough",
        }),
      });
      assert.equal(response.status, 409);
      assert.equal(transactionCalled, false);
      assert.deepEqual(await response.json(), {
        error: "This WhatsApp phone number is already connected to another agent",
      });
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

});

describe("WhatsApp connection verification rate limits", () => {
  it("returns HTTP 429 and Retry-After when Meta throttles account verification", async () => {
    process.env.WHATSAPP_GRAPH_API_VERSION = "v23.0";
    const prisma = {
      agent: { findFirst: async () => ({ id: "agent-a" }) },
    } as unknown as PrismaClient;
    const auth: RequestHandler = (request, _response, next) => {
      request.auth = { tenantId: "tenant-a", userId: "user-a", sessionId: "session-a", email: "a@example.test" };
      next();
    };
    const app = express();
    app.use(express.json());
    app.use(createWhatsAppRouter(prisma, auth, async () =>
      new Response(JSON.stringify({ error: { message: "User request limit reached" } }), {
        status: 429, headers: { "Retry-After": "41" },
      }),
    ));
    const server: Server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const response = await fetch(`http://127.0.0.1:${address.port}/agents/agent-a/providers/whatsapp/connect`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ phoneNumberId: "123456789", accessToken: "test-whatsapp-access-token-long-enough" }),
      });
      assert.equal(response.status, 429);
      assert.equal(response.headers.get("retry-after"), "41");
      assert.deepEqual(await response.json(), {
        error: "Meta is rate limiting WhatsApp connection verification. Please retry later.",
      });
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});


describe("WhatsApp WABA ownership verification", () => {
  it("blocks the WABA membership request before provider I/O when its quota gate denies", async () => {
    process.env.WHATSAPP_GRAPH_API_VERSION = "v23.0";
    let providerFetchCalls = 0;
    const seenOperations: string[] = [];
    const prisma = {
      agent: { findFirst: async () => ({ id: "agent-a" }) },
    } as unknown as PrismaClient;
    const auth: RequestHandler = (request, _response, next) => {
      request.auth = { tenantId: "tenant-a", userId: "user-a", sessionId: "session-a", email: "a@example.test" };
      next();
    };
    const app = express();
    app.use(express.json());
    app.use(createWhatsAppRouter(
      prisma,
      auth,
      async () => {
        providerFetchCalls += 1;
        return new Response(JSON.stringify({ id: "123456789" }), { status: 200 });
      },
      async (operation) => {
        seenOperations.push(operation);
        if (operation === "waba.phone_numbers") throw new ProviderRateLimitError("WhatsApp", "29", "quota exceeded");
      },
    ));
    const server: Server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const response = await fetch(`http://127.0.0.1:${address.port}/agents/agent-a/providers/whatsapp/connect`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          phoneNumberId: "123456789",
          businessAccountId: "987654321",
          accessToken: "test-whatsapp-access-token-long-enough",
        }),
      });
      assert.equal(response.status, 429);
      assert.equal(response.headers.get("retry-after"), "29");
      assert.deepEqual(seenOperations, ["phone_number.profile", "waba.phone_numbers"]);
      assert.equal(providerFetchCalls, 1);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("rejects a WABA claim when Meta does not list the connected phone number under it", async () => {
    process.env.WHATSAPP_GRAPH_API_VERSION = "v23.0";
    let providerFetchCalls = 0;
    let transactionCalled = false;
    const prisma = {
      agent: { findFirst: async () => ({ id: "agent-a" }) },
      $transaction: async () => { transactionCalled = true; throw new Error("must not persist an unverified WABA"); },
    } as unknown as PrismaClient;
    const auth: RequestHandler = (request, _response, next) => {
      request.auth = { tenantId: "tenant-a", userId: "user-a", sessionId: "session-a", email: "a@example.test" };
      next();
    };
    const app = express();
    app.use(express.json());
    app.use(createWhatsAppRouter(prisma, auth, async () => {
      providerFetchCalls += 1;
      if (providerFetchCalls === 1) {
        return new Response(JSON.stringify({ id: "123456789" }), { status: 200 });
      }
      return new Response(JSON.stringify({ data: [{ id: "987654321" }] }), { status: 200 });
    }));
    const server: Server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const response = await fetch(`http://127.0.0.1:${address.port}/agents/agent-a/providers/whatsapp/connect`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          phoneNumberId: "123456789",
          businessAccountId: "987654321",
          accessToken: "test-whatsapp-access-token-long-enough",
        }),
      });
      assert.equal(response.status, 400);
      assert.deepEqual(await response.json(), {
        error: "Meta could not verify that this phone number belongs to the supplied WhatsApp Business Account.",
      });
      assert.equal(providerFetchCalls, 2);
      assert.equal(transactionCalled, false);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});

describe("WhatsApp connection verification quota gate", () => {
  it("rejects before calling Meta when the configured local quota is exhausted", async () => {
    process.env.WHATSAPP_GRAPH_API_VERSION = "v23.0";
    let providerFetchCalls = 0;
    let gateIdentity: { tenant: string; account: string } | undefined;
    const prisma = {
      agent: { findFirst: async () => ({ id: "agent-a" }) },
    } as unknown as PrismaClient;
    const auth: RequestHandler = (request, _response, next) => {
      request.auth = {
        tenantId: "tenant-a", userId: "user-a", sessionId: "session-a", email: "a@example.test",
      };
      next();
    };
    const app = express();
    app.use(express.json());
    app.use(createWhatsAppRouter(
      prisma,
      auth,
      async () => {
        providerFetchCalls += 1;
        return new Response(JSON.stringify({ id: "123456789" }), { status: 200 });
      },
      async (operation, identity) => {
        assert.equal(operation, "phone_number.profile");
        gateIdentity = identity;
        throw new ProviderRateLimitError("WhatsApp", "37", "Configured quota exceeded");
      },
    ));
    const server: Server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const response = await fetch(`http://127.0.0.1:${address.port}/agents/agent-a/providers/whatsapp/connect`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          phoneNumberId: "123456789",
          accessToken: "test-whatsapp-access-token-long-enough",
        }),
      });
      assert.equal(response.status, 429);
      assert.equal(response.headers.get("retry-after"), "37");
      assert.deepEqual(gateIdentity, { tenant: "tenant-a", account: "123456789" });
      assert.equal(providerFetchCalls, 0);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});
