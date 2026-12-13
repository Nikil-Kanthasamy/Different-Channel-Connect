import assert from "node:assert/strict";
import express from "express";
import type { PrismaClient } from "@prisma/client";
import { createServer, type Server } from "node:http";
import { afterEach, describe, it } from "node:test";
import { encryptSecret } from "../src/security/token-crypto.js";
import { createTelegramWebhookRouter } from "../src/channels/telegram-webhook.js";

const originalEncryptionKey = process.env.TOKEN_ENCRYPTION_KEY;
const originalKeyId = process.env.TOKEN_ENCRYPTION_KEY_ID;
const key = Buffer.alloc(32, 11);
const secretCipher = Buffer.from(JSON.stringify(encryptSecret("expected-telegram-secret", key, "test-key")));

afterEach(() => {
  if (originalEncryptionKey === undefined) delete process.env.TOKEN_ENCRYPTION_KEY;
  else process.env.TOKEN_ENCRYPTION_KEY = originalEncryptionKey;
  if (originalKeyId === undefined) delete process.env.TOKEN_ENCRYPTION_KEY_ID;
  else process.env.TOKEN_ENCRYPTION_KEY_ID = originalKeyId;
});

async function withServer(prisma: PrismaClient, run: (baseUrl: string) => Promise<void>) {
  const app = express();
  app.use("/api/v1", createTelegramWebhookRouter(prisma));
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

function configureKey() {
  process.env.TOKEN_ENCRYPTION_KEY = key.toString("base64");
  process.env.TOKEN_ENCRYPTION_KEY_ID = "test-key";
}

describe("Telegram webhook HTTP boundary", () => {
  it("rejects an invalid per-bot secret before creating a durable receipt", async () => {
    configureKey();
    let receiptWrites = 0;
    const prisma = {
      channelAccount: {
        findFirst: async () => ({ id: "telegram-account", credential: { secretCipher } }),
      },
      providerEvent: {
        create: async () => { receiptWrites += 1; throw new Error("must not create"); },
      },
    } as unknown as PrismaClient;
    await withServer(prisma, async (baseUrl) => {
      const response = await fetch(baseUrl + "/api/v1/webhooks/telegram/123456", {
        method: "POST",
        headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "wrong-secret" },
        body: JSON.stringify({ update_id: 1 }),
      });
      assert.equal(response.status, 401);
      assert.deepEqual(await response.json(), { error: "Invalid Telegram webhook secret" });
      assert.equal(receiptWrites, 0);
    });
  });

  it("authenticates the bot before parsing the raw update body", async () => {
    configureKey();
    let receiptWrites = 0;
    const prisma = {
      channelAccount: {
        findFirst: async () => ({ id: "telegram-account", credential: { secretCipher } }),
      },
      providerEvent: {
        create: async () => { receiptWrites += 1; throw new Error("must not create"); },
      },
    } as unknown as PrismaClient;
    await withServer(prisma, async (baseUrl) => {
      const response = await fetch(baseUrl + "/api/v1/webhooks/telegram/123456", {
        method: "POST",
        headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "expected-telegram-secret" },
        body: "{malformed",
      });
      assert.equal(response.status, 400);
      assert.deepEqual(await response.json(), { error: "Invalid Telegram update JSON" });
      assert.equal(receiptWrites, 0);
    });
  });

  it("acknowledges a previously processed update without invoking receipt processing again", async () => {
    configureKey();
    let receiptInsertAttempts = 0;
    let processingLookups = 0;
    const prisma = {
      channelAccount: {
        findFirst: async () => ({ id: "telegram-account", credential: { secretCipher } }),
      },
      providerEvent: {
        create: async () => {
          receiptInsertAttempts += 1;
          throw { code: "P2002", meta: { target: ["provider", "externalEventId"] } };
        },
        findUnique: async () => {
          processingLookups += 1;
          return { id: "prior-receipt", processedAt: new Date() };
        },
      },
    } as unknown as PrismaClient;
    await withServer(prisma, async (baseUrl) => {
      const response = await fetch(baseUrl + "/api/v1/webhooks/telegram/123456", {
        method: "POST",
        headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "expected-telegram-secret" },
        body: JSON.stringify({
          update_id: 987,
          message: {
            message_id: 12, date: 1760000000, text: "hello",
            chat: { id: 123456 }, from: { id: 654321, first_name: "Test" },
          },
        }),
      });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { received: true, duplicate: true });
      assert.equal(receiptInsertAttempts, 1);
      assert.equal(processingLookups, 1);
    });
  });

});

describe("Telegram webhook request size boundary", () => {
  it("rejects an update larger than the raw-body limit before account lookup", async () => {
    let accountLookups = 0;
    const prisma = {
      channelAccount: { findFirst: async () => { accountLookups += 1; return null; } },
    } as unknown as PrismaClient;
    await withServer(prisma, async (baseUrl) => {
      const response = await fetch(baseUrl + "/api/v1/webhooks/telegram/123456", {
        method: "POST",
        headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "expected-telegram-secret" },
        body: "x".repeat(1024 * 1024 + 1),
      });
      assert.equal(response.status, 413);
      assert.equal(accountLookups, 0);
    });
  });
});
