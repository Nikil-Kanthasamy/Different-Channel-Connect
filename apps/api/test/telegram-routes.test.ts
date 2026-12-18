import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import express, { type RequestHandler } from "express";
import type { PrismaClient } from "@prisma/client";
import { createServer, type Server } from "node:http";
import { afterEach, describe, it } from "node:test";
import { createTelegramRouter } from "../src/channels/telegram-routes.js";
import { ProviderRateLimitError } from "../src/email/http-response.js";
import { ProviderQuotaUnavailableError } from "../src/security/provider-quota.js";

const originalApiBaseUrl = process.env.API_BASE_URL;
const originalEncryptionKey = process.env.TOKEN_ENCRYPTION_KEY;
const originalEncryptionKeyId = process.env.TOKEN_ENCRYPTION_KEY_ID;

interface HarnessOptions {
  existing?: { id: string; tenantId: string; agentId: string; status: string } | null;
  webhookFails?: boolean;
  webhookRateLimited?: boolean;
  credentialSupersededOnWebhookFailure?: boolean;
  transactionStatus?: string | null;
  quotaGate?: (operation: string, identity: { tenant: string; account: string }) => Promise<void>;
}

async function createHarness(options: HarnessOptions = {}) {
  process.env.API_BASE_URL = "https://api.example.test";
  process.env.TOKEN_ENCRYPTION_KEY = randomBytes(32).toString("base64");
  process.env.TOKEN_ENCRYPTION_KEY_ID = "test-key";
  const events: string[] = [];
  const quotaCalls: Array<{ operation: string; identity: { tenant: string; account: string } }> = [];
  let credentialCurrent: { accessTokenCipher: Uint8Array; secretCipher: Uint8Array } | null = null;
  const account = {
    id: options.existing?.id ?? "account-1",
    displayName: "@support_bot",
    status: "CONNECTED",
  };
  const existing = options.existing === undefined ? null : options.existing;
  const tx = {
    $queryRawUnsafe: async () => { events.push("provider-lock"); return []; },
    channelAccount: {
      count: async () => { events.push("capacity-count"); return 0; },
      findUnique: async () => {
        events.push("account-status-read");
        return options.transactionStatus === null
          ? null
          : { status: options.transactionStatus ?? existing?.status ?? "CONNECTED" };
      },
      create: async () => { events.push("account-create"); return account; },
      update: async () => { events.push("account-update"); return account; },
      updateMany: async (args: { data?: { status?: string } }) => {
        events.push(args.data?.status === "PENDING" ? "account-pending" : "account-disconnect");
        return { count: 1 };
      },
    },
    encryptedCredential: {
      upsert: async (args: unknown) => {
        events.push("credential-upsert");
        const value = args as { create: { accessTokenCipher: Uint8Array; secretCipher: Uint8Array }; update: { accessTokenCipher: Uint8Array; secretCipher: Uint8Array } };
        credentialCurrent = { accessTokenCipher: value.create?.accessTokenCipher ?? value.update.accessTokenCipher, secretCipher: value.create?.secretCipher ?? value.update.secretCipher };
        return args;
      },
      findUnique: async () => credentialCurrent,
      deleteMany: async () => { events.push("credential-delete"); credentialCurrent = null; return { count: 1 }; },
    },
    auditLog: {
      create: async (args: { data?: { action?: string } }) => {
        events.push(args.data?.action === "channel_account.connection_failed" ? "failure-audit" : "audit-create");
        return {};
      },
    },
  };
  const prisma = {
    agent: { findFirst: async () => ({ id: "agent-1" }) },
    channelAccount: { findUnique: async () => existing },
    $transaction: async (callback: (transaction: typeof tx) => Promise<unknown>) => {
      const result = await callback(tx);
      events.push(events.includes("telegram-setWebhook") ? "cleanup-transaction-resolved" : "transaction-resolved");
      return result;
    },
  } as unknown as PrismaClient;
  const requireAuth: RequestHandler = (request, _response, next) => {
    request.auth = { tenantId: "tenant-1", userId: "user-1", sessionId: "session-1", email: "test@example.test" };
    next();
  };
  const app = express();
  app.use(express.json());
  app.use(createTelegramRouter(prisma, requireAuth, async (input, init) => {
    const url = String(input);
    if (url.endsWith("/getMe")) {
      events.push("telegram-getMe");
      return new Response(JSON.stringify({
        ok: true,
        result: { id: 123456, is_bot: true, first_name: "Support", username: "support_bot" },
      }), { status: 200 });
    }
    if (url.endsWith("/setWebhook")) {
      events.push("telegram-setWebhook");
      if (options.webhookFails || options.webhookRateLimited) {
        if (options.credentialSupersededOnWebhookFailure) {
          credentialCurrent = {
            accessTokenCipher: Buffer.from("newer-access-token"),
            secretCipher: Buffer.from("newer-webhook-secret"),
          };
        }
        return options.webhookRateLimited
          ? new Response(JSON.stringify({ ok: false, description: "Too Many Requests", parameters: { retry_after: 31 } }), { status: 429 })
          : new Response(JSON.stringify({ ok: false, description: "Webhook rejected" }), { status: 400 });
      }
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      assert.equal(body.url, "https://api.example.test/api/v1/webhooks/telegram/123456");
      assert.equal(typeof body.secret_token, "string");
      return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
    }
    throw new Error("Unexpected Telegram API URL: " + url);
  }, async (operation, identity) => {
    quotaCalls.push({ operation, identity });
    await options.quotaGate?.(operation, identity);
  }));
  const server: Server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Test server did not bind to a TCP port");
  const response = await fetch(`http://127.0.0.1:${address.port}/agents/agent-1/providers/telegram/connect`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ botToken: "123456:abcdefghijklmnopqrstuvwxyz" }),
  });
  return {
    events,
    quotaCalls,
    response,
    close: () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
}

afterEach(() => {
  if (originalApiBaseUrl === undefined) delete process.env.API_BASE_URL;
  else process.env.API_BASE_URL = originalApiBaseUrl;
  if (originalEncryptionKey === undefined) delete process.env.TOKEN_ENCRYPTION_KEY;
  else process.env.TOKEN_ENCRYPTION_KEY = originalEncryptionKey;
  if (originalEncryptionKeyId === undefined) delete process.env.TOKEN_ENCRYPTION_KEY_ID;
  else process.env.TOKEN_ENCRYPTION_KEY_ID = originalEncryptionKeyId;
});

describe("Telegram account connection lifecycle", () => {
  it("persists the account and encrypted credentials before registering its webhook", async () => {
    const harness = await createHarness();
    try {
      assert.equal(harness.response.status, 201);
      assert.deepEqual(harness.events.slice(-4), [
        "credential-upsert", "audit-create", "transaction-resolved", "telegram-setWebhook",
      ].slice(-5));
      assert.ok(harness.events.indexOf("account-create") < harness.events.indexOf("telegram-setWebhook"));
      assert.ok(harness.events.indexOf("credential-upsert") < harness.events.indexOf("telegram-setWebhook"));
      const body = await harness.response.json() as { account: { status: string }; bot: { username: string } };
      assert.equal(body.account.status, "CONNECTED");
      assert.equal(body.bot.username, "support_bot");
    } finally {
      await harness.close();
    }
  });

  it("rechecks status after acquiring the provider lock before enforcing capacity", async () => {
    const harness = await createHarness({
      existing: { id: "account-1", tenantId: "tenant-1", agentId: "agent-1", status: "CONNECTED" },
      transactionStatus: "DISCONNECTED",
    });
    try {
      assert.equal(harness.response.status, 201);
      const lock = harness.events.indexOf("provider-lock");
      const statusRead = harness.events.indexOf("account-status-read");
      const capacityCount = harness.events.indexOf("capacity-count");
      assert.ok(lock >= 0);
      assert.ok(statusRead > lock);
      assert.ok(capacityCount > statusRead);
      assert.ok(harness.events.indexOf("account-update") > capacityCount);
    } finally {
      await harness.close();
    }
  });


  it("retains credentials and marks the account pending when Telegram throttles webhook registration", async () => {
    const harness = await createHarness({ webhookRateLimited: true });
    try {
      assert.equal(harness.response.status, 429);
      assert.equal(harness.response.headers.get("retry-after"), "31");
      assert.ok(harness.events.includes("account-pending"));
      assert.ok(!harness.events.includes("account-disconnect"));
      assert.ok(!harness.events.includes("credential-delete"));
      assert.ok(harness.events.includes("failure-audit"));
      assert.deepEqual(await harness.response.json(), {
        error: "Telegram is rate limiting webhook registration. Please retry later.",
      });
    } finally {
      await harness.close();
    }
  });

  it("marks the persisted account disconnected when webhook registration fails", async () => {
    const harness = await createHarness({ webhookFails: true });
    try {
      assert.equal(harness.response.status, 503);
      assert.ok(harness.events.indexOf("transaction-resolved") < harness.events.indexOf("telegram-setWebhook"));
      assert.ok(harness.events.indexOf("telegram-setWebhook") < harness.events.lastIndexOf("provider-lock"));
      assert.ok(harness.events.lastIndexOf("provider-lock") < harness.events.indexOf("account-disconnect"));
      assert.ok(harness.events.indexOf("account-disconnect") < harness.events.indexOf("credential-delete"));
      assert.ok(harness.events.indexOf("credential-delete") < harness.events.indexOf("failure-audit"));
      assert.equal(harness.events.includes("cleanup-transaction-resolved"), true);
      assert.deepEqual(await harness.response.json(), { error: "Could not register the Telegram webhook. Check the public HTTPS API URL and try again." });
    } finally {
      await harness.close();
    }
  });


  it("does not delete credentials from a newer reconnect when an older webhook attempt fails", async () => {
    const harness = await createHarness({ webhookFails: true, credentialSupersededOnWebhookFailure: true });
    try {
      assert.equal(harness.response.status, 503);
      assert.equal(harness.events.includes("account-disconnect"), false);
      assert.equal(harness.events.includes("credential-delete"), false);
      assert.equal(harness.events.includes("failure-audit"), true);
      assert.ok(harness.events.lastIndexOf("provider-lock") > harness.events.indexOf("telegram-setWebhook"));
    } finally {
      await harness.close();
    }
  });

  it("does not register a webhook when the bot belongs to another agent", async () => {
    const harness = await createHarness({
      existing: { id: "other-account", tenantId: "tenant-else", agentId: "agent-else", status: "CONNECTED" },
    });
    try {
      assert.equal(harness.response.status, 409);
      assert.equal(harness.events.includes("telegram-setWebhook"), false);
      assert.equal(harness.events.some((event) => event.endsWith("upsert")), false);
    } finally {
      await harness.close();
    }
  });

  it("does not allow the same tenant to attach a bot owned by a different agent", async () => {
    const harness = await createHarness({
      existing: { id: "other-agent-account", tenantId: "tenant-1", agentId: "agent-else", status: "CONNECTED" },
    });
    try {
      assert.equal(harness.response.status, 409);
      assert.equal(harness.events.includes("telegram-setWebhook"), false);
      assert.equal(harness.events.includes("account-update"), false);
      assert.equal(harness.events.includes("credential-upsert"), false);
      assert.deepEqual(await harness.response.json(), {
        error: "This Telegram bot is already connected to another agent",
      });
    } finally {
      await harness.close();
    }
  });

});

describe("Telegram connection verification rate limits", () => {
  it("returns HTTP 429 and the Telegram retry_after value when getMe is throttled", async () => {
    const prisma = {
      agent: { findFirst: async () => ({ id: "agent-1" }) },
    } as unknown as PrismaClient;
    const auth: RequestHandler = (request, _response, next) => {
      request.auth = { tenantId: "tenant-1", userId: "user-1", sessionId: "session-1", email: "test@example.test" };
      next();
    };
    const app = express();
    app.use(express.json());
    app.use(createTelegramRouter(prisma, auth, async () =>
      new Response(JSON.stringify({
        ok: false, description: "Too Many Requests", parameters: { retry_after: 23 },
      }), { status: 429 }),
    ));
    const server: Server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const response = await fetch(`http://127.0.0.1:${address.port}/agents/agent-1/providers/telegram/connect`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ botToken: "12345678901234567890:abcdefghijklmnop" }),
      });
      assert.equal(response.status, 429);
      assert.equal(response.headers.get("retry-after"), "23");
      assert.deepEqual(await response.json(), {
        error: "Telegram is rate limiting bot verification. Please retry later.",
      });
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});


describe("Telegram connection quota enforcement", () => {
  it("blocks bot verification before calling Telegram when the configured quota is exhausted", async () => {
    const harness = await createHarness({
      quotaGate: async (operation) => {
        assert.equal(operation, "bot.profile");
        throw new ProviderRateLimitError("Telegram", "29", "Configured quota exceeded");
      },
    });
    try {
      assert.equal(harness.response.status, 429);
      assert.equal(harness.response.headers.get("retry-after"), "29");
      assert.deepEqual(harness.quotaCalls, [{
        operation: "bot.profile",
        identity: { tenant: "tenant-1", account: "123456" },
      }]);
      assert.equal(harness.events.includes("telegram-getMe"), false);
      assert.equal(harness.events.includes("account-create"), false);
    } finally {
      await harness.close();
    }
  });
});


describe("Telegram quota service outage handling", () => {
  it("fails closed with 503 before Telegram I/O when enforcement cannot evaluate quota", async () => {
    const harness = await createHarness({
      quotaGate: async () => {
        throw new ProviderQuotaUnavailableError("telegram");
      },
    });
    try {
      assert.equal(harness.response.status, 503);
      assert.deepEqual(await harness.response.json(), {
        error: "Telegram quota verification is temporarily unavailable. Please retry later.",
      });
      assert.equal(harness.events.includes("telegram-getMe"), false);
      assert.equal(harness.events.includes("account-create"), false);
    } finally {
      await harness.close();
    }
  });
});


describe("Telegram webhook quota enforcement", () => {
  it("keeps the verified bot pending with credentials intact when webhook quota is exhausted", async () => {
    const harness = await createHarness({
      quotaGate: async (operation) => {
        if (operation === "webhook.set") {
          throw new ProviderRateLimitError("Telegram", "17", "Configured quota exceeded");
        }
      },
    });
    try {
      assert.equal(harness.response.status, 429);
      assert.equal(harness.response.headers.get("retry-after"), "17");
      assert.deepEqual(harness.quotaCalls, [
        { operation: "bot.profile", identity: { tenant: "tenant-1", account: "123456" } },
        { operation: "webhook.set", identity: { tenant: "tenant-1", account: "123456" } },
      ]);
      assert.equal(harness.events.includes("telegram-setWebhook"), false);
      assert.equal(harness.events.includes("account-pending"), true);
      assert.equal(harness.events.includes("account-disconnect"), false);
      assert.equal(harness.events.includes("credential-delete"), false);
    } finally {
      await harness.close();
    }
  });
});
