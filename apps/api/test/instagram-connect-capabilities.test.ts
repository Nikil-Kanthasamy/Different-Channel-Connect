import assert from "node:assert/strict";
import express, { type RequestHandler } from "express";
import type { PrismaClient } from "@prisma/client";
import { createServer, type Server } from "node:http";
import { afterEach, describe, it } from "node:test";
import { createInstagramRouter } from "../src/channels/instagram-routes.js";

const originalGraphVersion = process.env.INSTAGRAM_GRAPH_API_VERSION;
const originalEncryptionKey = process.env.TOKEN_ENCRYPTION_KEY;
const originalEncryptionKeyId = process.env.TOKEN_ENCRYPTION_KEY_ID;

afterEach(() => {
  if (originalGraphVersion === undefined) delete process.env.INSTAGRAM_GRAPH_API_VERSION;
  else process.env.INSTAGRAM_GRAPH_API_VERSION = originalGraphVersion;
  if (originalEncryptionKey === undefined) delete process.env.TOKEN_ENCRYPTION_KEY;
  else process.env.TOKEN_ENCRYPTION_KEY = originalEncryptionKey;
  if (originalEncryptionKeyId === undefined) delete process.env.TOKEN_ENCRYPTION_KEY_ID;
  else process.env.TOKEN_ENCRYPTION_KEY_ID = originalEncryptionKeyId;
});

describe("Instagram account connection capabilities", () => {
  it("advertises message reactions on newly connected accounts", async () => {
    process.env.INSTAGRAM_GRAPH_API_VERSION = "v23.0";
    process.env.TOKEN_ENCRYPTION_KEY = Buffer.alloc(32, 8).toString("base64");
    process.env.TOKEN_ENCRYPTION_KEY_ID = "test-key";
    let createdAccount: Record<string, unknown> | undefined;
    let credentialCreate: Record<string, unknown> | undefined;
    const prisma = {
      agent: { findFirst: async () => ({ id: "agent-a" }) },
      channelAccount: {
        findUnique: async () => null,
      },
      $transaction: async (callback: (tx: unknown) => Promise<unknown>) => callback({
        $queryRawUnsafe: async () => [],
        channelAccount: {
          count: async () => 0,
          create: async (args: { data: Record<string, unknown> }) => {
            createdAccount = args.data;
            return { id: "account-a", displayName: "test_ig", status: "CONNECTED" };
          },
        },
        encryptedCredential: {
          upsert: async (args: { create: Record<string, unknown> }) => {
            credentialCreate = args.create;
            return {};
          },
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
    app.use(createInstagramRouter(prisma, auth, async (input, init) => {
      assert.equal(String(input), "https://graph.instagram.com/v23.0/me?fields=user_id%2Cusername");
      assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer instagram-access-token-long");
      return new Response(JSON.stringify({ user_id: "17841400000000001", username: "test_ig" }), { status: 200 });
    }));
    const server: Server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const response = await fetch(`http://127.0.0.1:${address.port}/agents/agent-a/providers/instagram/connect`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ accessToken: "instagram-access-token-long" }),
      });
      assert.equal(response.status, 201);
      assert.deepEqual(createdAccount?.capabilities, [
        "list_accounts", "list_conversations", "read_messages", "send_messages", "react_to_messages", "webhooks",
      ]);
      assert.ok(credentialCreate?.accessTokenCipher instanceof Uint8Array);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});

describe("Instagram account connection ownership", () => {
  it("rejects an account owned by another tenant without persisting credentials", async () => {
    process.env.INSTAGRAM_GRAPH_API_VERSION = "v23.0";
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
    app.use(createInstagramRouter(prisma, auth, async () =>
      new Response(JSON.stringify({ user_id: "17841400000000001", username: "foreign_ig" }), { status: 200 }),
    ));
    const server: Server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const response = await fetch(`http://127.0.0.1:${address.port}/agents/agent-a/providers/instagram/connect`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ accessToken: "instagram-access-token-long" }),
      });
      assert.equal(response.status, 409);
      assert.equal(transactionCalled, false);
      assert.deepEqual(await response.json(), {
        error: "This Instagram account is already connected to another agent",
      });
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});
