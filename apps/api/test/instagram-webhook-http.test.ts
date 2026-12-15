import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import express from "express";
import { Prisma, type PrismaClient } from "@prisma/client";
import { createServer, type Server } from "node:http";
import { afterEach, describe, it } from "node:test";
import { createInstagramWebhookRouter } from "../src/channels/instagram-webhook.js";

const originalAppSecret = process.env.META_APP_SECRET;
afterEach(() => {
  if (originalAppSecret === undefined) delete process.env.META_APP_SECRET;
  else process.env.META_APP_SECRET = originalAppSecret;
});

async function withServer(prisma: PrismaClient, run: (baseUrl: string) => Promise<void>) {
  const app = express();
  app.use("/api/v1", createInstagramWebhookRouter(prisma));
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

describe("Instagram webhook HTTP boundary", () => {
  it("rejects an invalid raw-body signature before looking up an account", async () => {
    process.env.META_APP_SECRET = "test-meta-secret";
    let accountLookups = 0;
    const prisma = {
      channelAccount: {
        findFirst: async () => { accountLookups += 1; throw new Error("must not query"); },
      },
    } as unknown as PrismaClient;
    await withServer(prisma, async (baseUrl) => {
      const response = await fetch(baseUrl + "/api/v1/webhooks/instagram", {
        method: "POST",
        headers: { "content-type": "application/json", "x-hub-signature-256": "sha256=" + "0".repeat(64) },
        body: JSON.stringify({ object: "instagram", entry: [] }),
      });
      assert.equal(response.status, 401);
      assert.deepEqual(await response.json(), { error: "Invalid Meta webhook signature" });
      assert.equal(accountLookups, 0);
    });
  });

  it("uses the signed Instagram professional-account ID to select a connected account", async () => {
    const appSecret = "test-meta-secret";
    process.env.META_APP_SECRET = appSecret;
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
      object: "instagram",
      entry: [{
        id: "17841400000000001",
        messaging: [{
          sender: { id: "1234567890123" },
          timestamp: 1760000000000,
          message: { mid: "igmid.test-message", text: "hello" },
        }],
      }],
    };
    const rawBody = JSON.stringify(payload);
    const signature = "sha256=" + createHmac("sha256", appSecret).update(rawBody).digest("hex");
    await withServer(prisma, async (baseUrl) => {
      const response = await fetch(baseUrl + "/api/v1/webhooks/instagram", {
        method: "POST",
        headers: { "content-type": "application/json", "x-hub-signature-256": signature },
        body: rawBody,
      });
      assert.equal(response.status, 503);
      assert.deepEqual(await response.json(), { error: "Instagram account is not connected yet" });
      assert.deepEqual(lookup, {
        provider: "INSTAGRAM",
        externalAccountId: "17841400000000001",
        status: "CONNECTED",
      });
    });
  });

  it("acknowledges a replayed message receipt without mutating the conversation", async () => {
    const appSecret = "test-meta-secret";
    process.env.META_APP_SECRET = appSecret;
    let conversationWrites = 0;
    let messageWrites = 0;
    let receiptInsertAttempts = 0;
    const prisma = {
      channelAccount: {
        findFirst: async () => ({ id: "account-1" }),
      },
      providerEvent: {
        findUnique: async () => null,
      },
      $transaction: async (callback: (tx: unknown) => Promise<unknown>) => callback({
        providerEvent: {
          createMany: async () => { receiptInsertAttempts += 1; return { count: 0 }; },
        },
        conversation: {
          upsert: async () => { conversationWrites += 1; return { id: "conversation-1" }; },
        },
        message: {
          create: async () => { messageWrites += 1; return { id: "message-1" }; },
        },
      }),
    } as unknown as PrismaClient;
    const payload = {
      object: "instagram",
      entry: [{
        id: "17841400000000001",
        messaging: [{
          sender: { id: "1234567890123" },
          timestamp: 1760000000000,
          message: { mid: "igmid.replayed-message", text: "hello" },
        }],
      }],
    };
    const rawBody = JSON.stringify(payload);
    const signature = "sha256=" + createHmac("sha256", appSecret).update(rawBody).digest("hex");
    await withServer(prisma, async (baseUrl) => {
      const response = await fetch(baseUrl + "/api/v1/webhooks/instagram", {
        method: "POST",
        headers: { "content-type": "application/json", "x-hub-signature-256": signature },
        body: rawBody,
      });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), {
        received: true, processed: 0, reactionsProcessed: 0, duplicates: 1,
      });
      assert.equal(receiptInsertAttempts, 1);
      assert.equal(conversationWrites, 0);
      assert.equal(messageWrites, 0);
    });
  });


  it("serializes concurrent reaction metadata updates to prevent lost reactions", async () => {
    const appSecret = "test-meta-secret";
    process.env.META_APP_SECRET = appSecret;
    let transactionOptions: { isolationLevel?: string } | undefined;
    const prisma = {
      channelAccount: {
        findFirst: async () => ({ id: "account-1" }),
      },
      providerEvent: {
        updateMany: async () => ({ count: 0 }),
      },
      $transaction: async (callback: (tx: unknown) => Promise<unknown>, options?: { isolationLevel?: string }) => {
        transactionOptions = options;
        return callback({
          providerEvent: {
            createMany: async () => ({ count: 1 }),
            update: async () => ({}),
          },
          message: {
            findFirst: async () => null,
          },
        });
      },
    } as unknown as PrismaClient;
    const payload = {
      object: "instagram",
      entry: [{
        id: "17841400000000001",
        messaging: [{
          sender: { id: "1234567890123" },
          timestamp: 1760000000000,
          reaction: { mid: "igmid.outbound", action: "react", emoji: "❤️" },
        }],
      }],
    };
    const rawBody = JSON.stringify(payload);
    const signature = "sha256=" + createHmac("sha256", appSecret).update(rawBody).digest("hex");
    await withServer(prisma, async (baseUrl) => {
      const response = await fetch(baseUrl + "/api/v1/webhooks/instagram", {
        method: "POST",
        headers: { "content-type": "application/json", "x-hub-signature-256": signature },
        body: rawBody,
      });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), {
        received: true, processed: 0, reactionsProcessed: 1, duplicates: 0,
      });
      assert.equal(transactionOptions?.isolationLevel, Prisma.TransactionIsolationLevel.Serializable);
    });
  });

});

describe("Instagram webhook request size boundary", () => {
  it("rejects a payload larger than the raw-body limit before signature verification or account lookup", async () => {
    let accountLookups = 0;
    const prisma = {
      channelAccount: { findFirst: async () => { accountLookups += 1; return null; } },
    } as unknown as PrismaClient;
    await withServer(prisma, async (baseUrl) => {
      const response = await fetch(baseUrl + "/api/v1/webhooks/instagram", {
        method: "POST",
        headers: { "content-type": "application/json", "x-hub-signature-256": "sha256=" + "0".repeat(64) },
        body: "x".repeat(2 * 1024 * 1024 + 1),
      });
      assert.equal(response.status, 413);
      assert.equal(accountLookups, 0);
    });
  });
});
