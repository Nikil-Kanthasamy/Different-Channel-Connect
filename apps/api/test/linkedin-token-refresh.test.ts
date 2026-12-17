import assert from "node:assert/strict";
import express, { type RequestHandler } from "express";
import type { PrismaClient } from "@prisma/client";
import { createServer, type Server } from "node:http";
import { describe, it } from "node:test";
import { createLinkedInRouter } from "../src/channels/linkedin-routes.js";
import { decodeEncryptionKey, decryptSecret, encryptSecret } from "../src/security/token-crypto.js";

describe("LinkedIn refresh-token publishing", () => {
  it("refreshes an expired access token under a database lock and preserves token rotation", async () => {
    const previous = {
      key: process.env.TOKEN_ENCRYPTION_KEY,
      keyId: process.env.TOKEN_ENCRYPTION_KEY_ID,
      version: process.env.LINKEDIN_API_VERSION,
      clientId: process.env.LINKEDIN_CLIENT_ID,
      clientSecret: process.env.LINKEDIN_CLIENT_SECRET,
      redirectUri: process.env.LINKEDIN_REDIRECT_URI,
    };
    process.env.TOKEN_ENCRYPTION_KEY = Buffer.alloc(32, 11).toString("base64");
    process.env.TOKEN_ENCRYPTION_KEY_ID = "test-v1";
    process.env.LINKEDIN_API_VERSION = "202612";
    process.env.LINKEDIN_CLIENT_ID = "test-client-id";
    process.env.LINKEDIN_CLIENT_SECRET = "test-client-secret";
    process.env.LINKEDIN_REDIRECT_URI = "https://app.example.test/oauth/linkedin/callback";
    const key = decodeEncryptionKey();
    const seal = (value: string) => new Uint8Array(Buffer.from(JSON.stringify(encryptSecret(value, key, "test-v1"))));
    const open = (cipher: Uint8Array) => decryptSecret(JSON.parse(Buffer.from(cipher).toString("utf8")), key);
    const stored = {
      accessTokenCipher: seal("expired-access"),
      refreshTokenCipher: seal("old-refresh"),
      expiresAt: new Date(Date.now() - 60_000),
      scopes: ["openid", "profile", "email", "w_member_social"],
    };
    let lockCalled = false;
    let credentialUpdate: Record<string, unknown> | undefined;
    let postedWith = "";
    const prisma = {
      channelAccount: {
        findFirst: async () => ({
          id: "account-1",
          tenantId: "tenant-1",
          agentId: "agent-1",
          provider: "LINKEDIN",
          status: "CONNECTED",
          externalAccountId: "member-123",
          credential: stored,
        }),
      },
      $transaction: async (action: (tx: unknown) => Promise<unknown>) => action({
        $queryRawUnsafe: async () => { lockCalled = true; },
        encryptedCredential: {
          findUnique: async () => stored,
          update: async (args: { data: Record<string, unknown> }) => { credentialUpdate = args.data; },
        },
      }),
      channelAccountUpdate: async () => undefined,
      outboundDelivery: {
        findUnique: async () => null,
        create: async () => ({ id: "delivery-1" }),
        updateMany: async () => ({ count: 1 }),
      },
      auditLog: { create: async () => undefined },
    } as unknown as PrismaClient & { channelAccountUpdate: () => Promise<void> };
    const auth: RequestHandler = (request, _response, next) => {
      Object.assign(request, { auth: { userId: "user-1", tenantId: "tenant-1", sessionId: "session-1" } });
      next();
    };
    const app = express();
    app.use(express.json());
    app.use(createLinkedInRouter(prisma, auth, async (url, init) => {
      if (String(url) === "https://www.linkedin.com/oauth/v2/accessToken") {
        const form = new URLSearchParams(String(init?.body));
        assert.equal(form.get("grant_type"), "refresh_token");
        assert.equal(form.get("refresh_token"), "old-refresh");
        return new Response(JSON.stringify({
          access_token: "fresh-access",
          refresh_token: "rotated-refresh",
          expires_in: 3600,
        }), { status: 200 });
      }
      assert.equal(String(url), "https://api.linkedin.com/rest/posts");
      postedWith = new Headers(init?.headers).get("Authorization") ?? "";
      return new Response(null, { status: 201, headers: { "x-restli-id": "urn:li:share:refresh-test" } });
    }));
    const server: Server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    try {
      const response = await fetch(
        "http://127.0.0.1:" + address.port + "/agents/agent-1/channels/account-1/linkedin/posts",
        { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: "Fresh post", idempotencyKey: "linkedin-refresh-key-01" }) },
      );
      assert.equal(response.status, 201);
      assert.equal(lockCalled, true);
      assert.equal(postedWith, "Bearer fresh-access");
      assert.ok(credentialUpdate);
      assert.equal(open(credentialUpdate.accessTokenCipher as Uint8Array), "fresh-access");
      assert.equal(open(credentialUpdate.refreshTokenCipher as Uint8Array), "rotated-refresh");
      assert.ok((credentialUpdate.expiresAt as Date).getTime() > Date.now());
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      if (previous.key === undefined) delete process.env.TOKEN_ENCRYPTION_KEY;
      else process.env.TOKEN_ENCRYPTION_KEY = previous.key;
      if (previous.keyId === undefined) delete process.env.TOKEN_ENCRYPTION_KEY_ID;
      else process.env.TOKEN_ENCRYPTION_KEY_ID = previous.keyId;
      if (previous.version === undefined) delete process.env.LINKEDIN_API_VERSION;
      else process.env.LINKEDIN_API_VERSION = previous.version;
      if (previous.clientId === undefined) delete process.env.LINKEDIN_CLIENT_ID;
      else process.env.LINKEDIN_CLIENT_ID = previous.clientId;
      if (previous.clientSecret === undefined) delete process.env.LINKEDIN_CLIENT_SECRET;
      else process.env.LINKEDIN_CLIENT_SECRET = previous.clientSecret;
      if (previous.redirectUri === undefined) delete process.env.LINKEDIN_REDIRECT_URI;
      else process.env.LINKEDIN_REDIRECT_URI = previous.redirectUri;
    }
  });
});
