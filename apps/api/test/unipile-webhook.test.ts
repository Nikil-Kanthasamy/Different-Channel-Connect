import assert from "node:assert/strict";
import express from "express";
import { createServer } from "node:http";
import { createHmac } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { describe, it } from "node:test";
import { handleUnipileWebhook, InvalidUnipileWebhookSignatureError, isDuplicateProviderEventError, resolveUnipileProvider, unipileWebhookErrorResponse, verifyUnipileSignature } from "../src/channels/unipile-webhook.js";
import { assertUnipileAccountIdentity } from "../src/channels/unipile-routes.js";
import { createApiRateLimit } from "../src/security/rate-limit.js";

describe("Unipile webhook error responses", () => {
  it("classifies signature and payload errors without exposing internal exception details", () => {
    assert.deepEqual(unipileWebhookErrorResponse(new InvalidUnipileWebhookSignatureError()), {
      status: 401,
      error: "Invalid webhook signature",
    });
    assert.deepEqual(unipileWebhookErrorResponse(new SyntaxError("Unexpected token in private payload")), {
      status: 400,
      error: "Invalid webhook payload",
    });
    assert.deepEqual(unipileWebhookErrorResponse(new Error("database password leaked in internal exception")), {
      status: 503,
      error: "Webhook processing temporarily unavailable",
    });
    assert.deepEqual(unipileWebhookErrorResponse(new Error("database signature column unavailable")), {
      status: 503,
      error: "Webhook processing temporarily unavailable",
    });
    assert.deepEqual(unipileWebhookErrorResponse("arbitrary failure"), {
      status: 503,
      error: "Webhook processing temporarily unavailable",
    });
  });
});

describe("Unipile webhook signature", () => {
  it("verifies the raw-body HMAC signature", () => {
    const body = Buffer.from('{"type":"message.new","id":"evt_1"}');
    const timestamp = String(Math.floor(Date.now() / 1000));
    const secret = "unipile-test-secret";
    const digest = createHmac("sha256", secret).update(timestamp + "." + body.toString("utf8")).digest("hex");
    assert.equal(verifyUnipileSignature(body, "t=" + timestamp + ",v0=" + digest, secret), true);
  });

  it("rejects modified bodies, invalid signatures and stale timestamps", () => {
    const body = Buffer.from('{"type":"message.new","id":"evt_1"}');
    const timestamp = String(Math.floor(Date.now() / 1000));
    const secret = "unipile-test-secret";
    const digest = createHmac("sha256", secret).update(timestamp + "." + body.toString("utf8")).digest("hex");
    assert.equal(verifyUnipileSignature(Buffer.from(body.toString("utf8") + " "), "t=" + timestamp + ",v0=" + digest, secret), false);
    assert.equal(verifyUnipileSignature(body, "t=" + timestamp + ",v0=bad", secret), false);
    assert.equal(verifyUnipileSignature(body, "t=1,v0=" + digest, secret), false);
  });
});


describe("Unipile callback account identity", () => {
  it("accepts only the exact account ID requested from the provider", () => {
    assert.doesNotThrow(() => assertUnipileAccountIdentity("account-123", "account-123"));
    assert.throws(() => assertUnipileAccountIdentity("account-123", "account-456"));
    assert.throws(() => assertUnipileAccountIdentity("account-123", ""));
    assert.throws(() => assertUnipileAccountIdentity("", "account-123"));
  });
});


describe("Unipile provider mapping", () => {
  it("maps only supported provider names to persisted provider values", () => {
    assert.equal(resolveUnipileProvider("whatsapp"), "WHATSAPP");
    assert.equal(resolveUnipileProvider("INSTAGRAM"), "INSTAGRAM");
    assert.equal(resolveUnipileProvider("linkedin"), "LINKEDIN");
    assert.equal(resolveUnipileProvider("telegram"), "TELEGRAM");
    assert.equal(resolveUnipileProvider("imap"), "IMAP_SMTP");
  });

  it("rejects missing and unsupported providers instead of assigning a false provider namespace", () => {
    assert.throws(() => resolveUnipileProvider(undefined), /Unsupported or missing/);
    assert.throws(() => resolveUnipileProvider("unknown-provider"), /Unsupported or missing/);
    assert.throws(() => resolveUnipileProvider("gmail"), /Unsupported or missing/);
  });
});

describe("Unipile webhook event deduplication", () => {
  it("acknowledges only the provider-event composite unique constraint", () => {
    assert.equal(isDuplicateProviderEventError({
      code: "P2002",
      meta: { target: ["provider", "externalEventId"] },
    }), true);
    assert.equal(isDuplicateProviderEventError({
      code: "P2002",
      meta: { target: ["conversationId", "externalMessageId"] },
    }), false);
    assert.equal(isDuplicateProviderEventError({
      code: "P2002",
      meta: { target: ["email"] },
    }), false);
    assert.equal(isDuplicateProviderEventError({ code: "P2003", meta: { target: ["provider", "externalEventId"] } }), false);
    assert.equal(isDuplicateProviderEventError(new Error("database unavailable")), false);
  });
});


describe("Unipile webhook receipt recovery", () => {
  const secret = "unipile-receipt-test-secret";
  const signedRequest = () => {
    const body = Buffer.from(JSON.stringify({
      id: "evt_unlinked_account",
      type: "message.new",
      account_id: "not-linked-yet",
      account_provider: "whatsapp",
      payload: { id: "msg_1", chat_id: "chat_1", text: "hello" },
    }));
    const timestamp = String(Math.floor(Date.now() / 1000));
    const digest = createHmac("sha256", secret).update(timestamp + "." + body.toString("utf8")).digest("hex");
    return { body, signature: "t=" + timestamp + ",v0=" + digest };
  };

  it("keeps events for not-yet-linked accounts pending for later retry", async () => {
    const previousSecret = process.env.UNIPILE_WEBHOOK_SECRET;
    process.env.UNIPILE_WEBHOOK_SECRET = secret;
    const receiptUpdates: Array<Record<string, unknown>> = [];
    const prisma = {
      providerEvent: {
        create: async () => ({}),
        update: async (args: { data: Record<string, unknown> }) => { receiptUpdates.push(args.data); return {}; },
      },
      $transaction: async (callback: (tx: unknown) => Promise<unknown>) => callback({
        providerEvent: { update: async (args: { data: Record<string, unknown> }) => { receiptUpdates.push(args.data); return {}; } },
        channelAccount: { findUnique: async () => null },
      }),
    } as unknown as PrismaClient;
    try {
      const request = signedRequest();
      const result = await handleUnipileWebhook(prisma, request.body, request.signature);
      assert.deepEqual(result, { duplicate: false });
      assert.equal(receiptUpdates.some((data) => data.processingError === "No local account matches this Unipile account ID"), true);
      assert.equal(receiptUpdates.some((data) => "processedAt" in data), false);
    } finally {
      if (previousSecret === undefined) delete process.env.UNIPILE_WEBHOOK_SECRET;
      else process.env.UNIPILE_WEBHOOK_SECRET = previousSecret;
    }
  });

  it("records unexpected processing failures as retryable receipts", async () => {
    const previousSecret = process.env.UNIPILE_WEBHOOK_SECRET;
    process.env.UNIPILE_WEBHOOK_SECRET = secret;
    let failureUpdate: Record<string, unknown> | undefined;
    const prisma = {
      providerEvent: {
        create: async () => ({}),
        updateMany: async (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
          assert.equal(args.where.processedAt, null);
          failureUpdate = args.data;
          return { count: 1 };
        },
      },
      $transaction: async (callback: (tx: unknown) => Promise<unknown>) => callback({
        providerEvent: { update: async () => ({}) },
        channelAccount: { findUnique: async () => { throw new Error("database read failed"); } },
      }),
    } as unknown as PrismaClient;
    try {
      const request = signedRequest();
      await assert.rejects(handleUnipileWebhook(prisma, request.body, request.signature), /database read failed/);
      assert.deepEqual(failureUpdate, { processingError: "Webhook processing failed; delivery may be retried" });
    } finally {
      if (previousSecret === undefined) delete process.env.UNIPILE_WEBHOOK_SECRET;
      else process.env.UNIPILE_WEBHOOK_SECRET = previousSecret;
    }
  });
});


describe("Unipile webhook recovery worker", () => {
  it("does not query receipts when the webhook secret is unavailable", async () => {
    const { recoverUnprocessedUnipileWebhooks } = await import("../src/channels/unipile-webhook-recovery.js");
    const previousSecret = process.env.UNIPILE_WEBHOOK_SECRET;
    delete process.env.UNIPILE_WEBHOOK_SECRET;
    let queried = false;
    const prisma = {
      providerEvent: { findMany: async () => { queried = true; return []; } },
    } as unknown as PrismaClient;
    try {
      assert.deepEqual(await recoverUnprocessedUnipileWebhooks(prisma), { examined: 0, recovered: 0, failed: 0 });
      assert.equal(queried, false);
    } finally {
      if (previousSecret !== undefined) process.env.UNIPILE_WEBHOOK_SECRET = previousSecret;
    }
  });

  it("replays an old durable receipt through the normal signed webhook handler", async () => {
    const { recoverUnprocessedUnipileWebhooks } = await import("../src/channels/unipile-webhook-recovery.js");
    const previousSecret = process.env.UNIPILE_WEBHOOK_SECRET;
    process.env.UNIPILE_WEBHOOK_SECRET = "recovery-worker-secret";
    const payload = {
      type: "system.notice",
      account_provider: "whatsapp",
    };
    let processedAt: Date | null = null;
    let queryArgs: Record<string, unknown> | undefined;
    const prisma = {
      providerEvent: {
        count: async () => 250,
        findMany: async (args: Record<string, unknown>) => {
          queryArgs = args;
          return [{ id: "receipt_1", provider: "WHATSAPP", externalEventId: "evt_recovery_without_account", payload }];
        },
        create: async () => { throw { code: "P2002", meta: { target: ["provider", "externalEventId"] } }; },
        findUnique: async () => ({ processedAt }),
        update: async (args: { data: { processedAt?: Date } }) => {
          processedAt = args.data.processedAt ?? null;
          return {};
        },
      },
      $transaction: async (callback: (tx: unknown) => Promise<unknown>) => callback({
        providerEvent: {
          update: async (args: { data: { processedAt?: Date } }) => {
            processedAt = args.data.processedAt ?? null;
            return {};
          },
        },
      }),
    } as unknown as PrismaClient;
    try {
      const result = await recoverUnprocessedUnipileWebhooks(prisma, {
        now: () => new Date("2026-12-03T00:00:00.000Z"),
        minimumAgeMs: 1_000,
      });
      assert.deepEqual(result, { examined: 1, recovered: 1, failed: 0 });
      assert.equal(queryArgs?.skip, (Math.floor(new Date("2026-12-03T00:00:00.000Z").getTime() / 30_000) * 25) % 250);
      assert.equal(processedAt instanceof Date, true);
      assert.equal(queryArgs?.where && (queryArgs.where as Record<string, unknown>).processedAt, null);
      assert.deepEqual((queryArgs?.where as Record<string, unknown>)?.receivedAt, {
        lt: new Date("2026-12-02T23:59:59.000Z"),
      });
      assert.deepEqual((queryArgs?.where as Record<string, unknown>)?.provider, {
        in: ["WHATSAPP", "INSTAGRAM", "LINKEDIN", "TELEGRAM", "IMAP_SMTP"],
      });
      assert.deepEqual((queryArgs?.where as Record<string, unknown>)?.eventType, {
        notIn: [
          "message.received",
          "message.status",
          "message.reaction_added",
          "message.reaction_removed",
          "message.edited",
          "callback_query.received",
        ],
      });
      assert.deepEqual(queryArgs?.select, {
        id: true, provider: true, externalEventId: true, payload: true,
      });
    } finally {
      if (previousSecret === undefined) delete process.env.UNIPILE_WEBHOOK_SECRET;
      else process.env.UNIPILE_WEBHOOK_SECRET = previousSecret;
    }
  });
});


describe("Unipile webhook request size boundary", () => {
  it("rejects a raw payload larger than 2 MiB before webhook processing", async () => {
    const app = express();
    let webhookCalls = 0;
    app.post("/api/v1/channels/webhook/unipile", express.raw({ type: "application/json", limit: "2mb" }), (_request, response) => {
      webhookCalls += 1;
      response.status(200).json({ received: true });
    });
    app.use((error: unknown, _request: express.Request, response: express.Response, next: express.NextFunction) => {
      if (response.headersSent) {
        next(error);
        return;
      }
      const status = typeof error === "object" && error !== null && "status" in error && typeof error.status === "number"
        ? error.status : 500;
      response.status(status === 413 ? 413 : 500).json({ error: status === 413 ? "Request body is too large" : "Internal server error" });
    });
    const server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const response = await fetch(`http://127.0.0.1:${address.port}/api/v1/channels/webhook/unipile`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "x".repeat(2 * 1024 * 1024 + 1),
      });
      assert.equal(response.status, 413);
      assert.deepEqual(await response.json(), { error: "Request body is too large" });
      assert.equal(webhookCalls, 0);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});


describe("Unipile hosted callback rate-limit ordering", () => {
  it("applies the public callback rate limit before JSON parsing", async () => {
    const app = express();
    let callbackCalls = 0;
    app.use("/api/v1/channels/unipile/callback", createApiRateLimit({ maxRequests: 1 }));
    app.use(express.json({ limit: "1mb" }));
    app.post("/api/v1/channels/unipile/callback/:callbackToken", (_request, response) => {
      callbackCalls += 1;
      response.status(200).json({ received: true });
    });
    app.use((error: unknown, _request: express.Request, response: express.Response, next: express.NextFunction) => {
      if (response.headersSent) { next(error); return; }
      const status = typeof error === "object" && error !== null && "status" in error && typeof error.status === "number"
        ? error.status : 500;
      response.status(status === 413 ? 413 : 500).json({ error: status === 413 ? "Request body is too large" : "Internal server error" });
    });
    const server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const url = `http://127.0.0.1:${address.port}/api/v1/channels/unipile/callback/token`;
      const first = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "attempt-1", account_id: "account-1" }),
      });
      assert.equal(first.status, 200);
      const second = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ payload: "x".repeat(1024 * 1024 + 1) }),
      });
      assert.equal(second.status, 429);
      assert.deepEqual(await second.json(), { error: "API request rate limit exceeded. Please retry later." });
      assert.equal(callbackCalls, 1);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});
