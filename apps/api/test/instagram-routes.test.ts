import assert from "node:assert/strict";
import express, { type RequestHandler } from "express";
import type { PrismaClient } from "@prisma/client";
import { createServer, type Server } from "node:http";
import { afterEach, describe, it } from "node:test";
import { decryptSecret, encryptSecret } from "../src/security/token-crypto.js";
import { createInstagramRouter } from "../src/channels/instagram-routes.js";

const originalEncryptionKey = process.env.TOKEN_ENCRYPTION_KEY;
const originalKeyId = process.env.TOKEN_ENCRYPTION_KEY_ID;
const key = Buffer.alloc(32, 7);
const authContext = { userId: "user-a", tenantId: "tenant-a", sessionId: "session-a", email: "a@example.test" };

afterEach(() => {
  if (originalEncryptionKey === undefined) delete process.env.TOKEN_ENCRYPTION_KEY;
  else process.env.TOKEN_ENCRYPTION_KEY = originalEncryptionKey;
  if (originalKeyId === undefined) delete process.env.TOKEN_ENCRYPTION_KEY_ID;
  else process.env.TOKEN_ENCRYPTION_KEY_ID = originalKeyId;
});

describe("Instagram long-lived token refresh route", () => {
  it("refreshes and encrypts the token, persists expiry, and writes a tenant audit record", async () => {
    process.env.TOKEN_ENCRYPTION_KEY = key.toString("base64");
    process.env.TOKEN_ENCRYPTION_KEY_ID = "test-key";
    const originalCipher = Buffer.from(JSON.stringify(encryptSecret("old-instagram-token", key, "test-key")));
    let credentialUpdate: Record<string, unknown> | undefined;
    let auditData: Record<string, unknown> | undefined;
    const prisma = {
      channelAccount: {
        findFirst: async (args: { where: Record<string, unknown> }) => {
          assert.deepEqual(args.where, {
            id: "account-a", agentId: "agent-a", tenantId: "tenant-a", provider: "INSTAGRAM", status: "CONNECTED",
          });
          return { id: "account-a", agentId: "agent-a", tenantId: "tenant-a" };
        },
      },
      encryptedCredential: {
        findUnique: async () => ({ accessTokenCipher: originalCipher }),
      },
      $transaction: async (callback: (tx: unknown) => Promise<unknown>) => callback({
        encryptedCredential: {
          update: async (args: { data: Record<string, unknown> }) => { credentialUpdate = args.data; return {}; },
        },
        auditLog: {
          create: async (args: { data: Record<string, unknown> }) => { auditData = args.data; return {}; },
        },
      }),
    } as unknown as PrismaClient;
    const auth: RequestHandler = (request, _response, next) => {
      Object.assign(request, { auth: authContext });
      next();
    };
    const app = express();
    app.use(createInstagramRouter(prisma, auth, async (url, init) => {
      assert.match(String(url), /^https:\/\/graph\.instagram\.com\/refresh_access_token\?/);
      assert.equal(init?.method, "GET");
      return new Response(JSON.stringify({
        access_token: "new-instagram-long-lived-token",
        token_type: "bearer",
        expires_in: 5_000_000,
      }));
    }));
    const server: Server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const response = await fetch(`http://127.0.0.1:${address.port}/agents/agent-a/providers/instagram/account-a/refresh`, {
        method: "POST",
      });
      assert.equal(response.status, 200);
      const body = await response.json() as { accountId: string; expiresAt: string };
      assert.equal(body.accountId, "account-a");
      assert.ok(Date.parse(body.expiresAt) > Date.now());
      assert.ok(credentialUpdate);
      const savedCipher = JSON.parse(Buffer.from(credentialUpdate.accessTokenCipher as Uint8Array).toString("utf8"));
      assert.equal(decryptSecret(savedCipher, key), "new-instagram-long-lived-token");
      assert.equal(credentialUpdate.encryptionKeyId, "test-key");
      assert.ok(credentialUpdate.expiresAt instanceof Date);
      assert.deepEqual(auditData?.metadata, {
        provider: "instagram", expiresAt: (credentialUpdate.expiresAt as Date).toISOString(),
      });
      assert.equal(auditData?.tenantId, "tenant-a");
      assert.equal(auditData?.resourceId, "account-a");
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});
