import assert from "node:assert/strict";
import { createOAuthState } from "../src/email/oauth.js";
import { encryptSecret } from "../src/security/token-crypto.js";
import express, { type RequestHandler } from "express";
import type { PrismaClient } from "@prisma/client";
import { createServer, type Server } from "node:http";
import { afterEach, describe, it } from "node:test";
import { createEmailOAuthRouter } from "../src/email/oauth-routes.js";

const environmentNames = [
  "MAX_ACCOUNTS_PER_PROVIDER_PER_AGENT", "OAUTH_STATE_SECRET", "TOKEN_ENCRYPTION_KEY",
  "TOKEN_ENCRYPTION_KEY_ID", "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET",
  "GOOGLE_REDIRECT_URI", "APP_BASE_URL",
] as const;
const originalEnvironment = Object.fromEntries(environmentNames.map((name) => [name, process.env[name]]));

afterEach(() => {
  for (const name of environmentNames) {
    const value = originalEnvironment[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

describe("email OAuth account capacity", () => {
  it("fails closed before creating an OAuth attempt when capacity is explicitly invalid", async () => {
    for (const configuredMaximum of ["", "0", "-1", "NaN", "Infinity", "10.5", "9007199254740992"]) {
      process.env.MAX_ACCOUNTS_PER_PROVIDER_PER_AGENT = configuredMaximum;
      let attemptCreated = false;
      const prisma = {
        agent: { findFirst: async () => ({ id: "agent-a" }) },
        channelAccount: { count: async () => 0 },
        oAuthAttempt: { create: async () => { attemptCreated = true; return {}; } },
      } as unknown as PrismaClient;
      const auth: RequestHandler = (request, _response, next) => {
        Object.assign(request, {
          auth: { userId: "user-a", tenantId: "tenant-a", sessionId: "session-a", email: "a@example.test" },
        });
        next();
      };
      const app = express();
      app.use(express.json());
      app.use(createEmailOAuthRouter(prisma, auth));
      const server: Server = createServer(app);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      try {
        const address = server.address();
        assert.ok(address && typeof address !== "string");
        const response = await fetch(`http://127.0.0.1:${address.port}/agents/agent-a/providers/gmail/connect`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        });
        assert.equal(response.status, 409, `expected ${JSON.stringify(configuredMaximum)} to fail closed`);
        const body = await response.json() as { capacity?: { allowed?: boolean; configuredMaximum?: number } };
        assert.equal(body.capacity?.allowed, false);
        assert.equal(body.capacity?.configuredMaximum, 0);
        assert.equal(attemptCreated, false);
      } finally {
        await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      }
    }
  });

  it("uses the default capacity only when the setting is absent", async () => {
    delete process.env.MAX_ACCOUNTS_PER_PROVIDER_PER_AGENT;
    let attemptCreated = false;
    const prisma = {
      agent: { findFirst: async () => ({ id: "agent-a" }) },
      channelAccount: { count: async () => 0 },
      oAuthAttempt: { create: async () => { attemptCreated = true; return {}; } },
    } as unknown as PrismaClient;
    const auth: RequestHandler = (request, _response, next) => {
      Object.assign(request, {
        auth: { userId: "user-a", tenantId: "tenant-a", sessionId: "session-a", email: "a@example.test" },
      });
      next();
    };
    const app = express();
    app.use(express.json());
    app.use(createEmailOAuthRouter(prisma, auth));
    const server: Server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const response = await fetch(`http://127.0.0.1:${address.port}/agents/agent-a/providers/gmail/connect`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      assert.equal(response.status, 503);
      assert.equal(attemptCreated, false);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
  it("rechecks fail-closed capacity inside the OAuth callback transaction", async () => {
    const originalFetch = globalThis.fetch;
    const stateSecret = "test-oauth-state-secret-with-more-than-thirty-two-characters";
    const encryptionKey = Buffer.alloc(32, 9);
    process.env.MAX_ACCOUNTS_PER_PROVIDER_PER_AGENT = "0";
    process.env.OAUTH_STATE_SECRET = stateSecret;
    process.env.TOKEN_ENCRYPTION_KEY = encryptionKey.toString("base64");
    process.env.TOKEN_ENCRYPTION_KEY_ID = "test-key";
    process.env.GOOGLE_CLIENT_ID = "google-client";
    process.env.GOOGLE_CLIENT_SECRET = "google-secret";
    process.env.GOOGLE_REDIRECT_URI = "https://example.test/api/v1/oauth/google/callback";
    process.env.APP_BASE_URL = "http://localhost:5173";
    const { state } = createOAuthState({ tenantId: "tenant-a", agentId: "agent-a" }, stateSecret);
    const codeVerifierCipher = Buffer.from(JSON.stringify(encryptSecret("test-pkce-verifier", encryptionKey, "test-key")));
    let accountCreated = false;
    const transactionOrder: string[] = [];
    const quotaIdentities: Array<{ provider: string; operation: string; account: string }> = [];
    let acquiredLockKey: string | undefined;
    globalThis.fetch = async (input) => {
      const url = String(input);
      if (url === "https://oauth2.googleapis.com/token") {
        return new Response(JSON.stringify({ access_token: "test-access-token", expires_in: 3600, scope: "gmail.readonly" }), { status: 200 });
      }
      if (url === "https://gmail.googleapis.com/gmail/v1/users/me/profile") {
        return new Response(JSON.stringify({ emailAddress: "mailbox@example.test" }), { status: 200 });
      }
      return new Response("unexpected request", { status: 404 });
    };
    const prisma = {
      oAuthAttempt: {
        findFirst: async () => ({
          id: "attempt-a", tenantId: "tenant-a", agentId: "agent-a", provider: "GMAIL",
          codeVerifierCipher, expiresAt: new Date(Date.now() + 60_000), usedAt: null,
        }),
        updateMany: async () => ({ count: 1 }),
      },
      channelAccount: { findUnique: async () => null },
      $transaction: async (callback: (tx: unknown) => Promise<unknown>) => callback({
        oAuthAttempt: { updateMany: async () => ({ count: 1 }) },
        $queryRawUnsafe: async (_query: string, lockKey: string) => {
          transactionOrder.push("lock");
          acquiredLockKey = lockKey;
          return [];
        },
        channelAccount: {
          findUnique: async () => null,
          count: async () => {
            transactionOrder.push("capacity-count");
            return 0;
          },
          create: async () => { accountCreated = true; return {}; },
        },
        encryptedCredential: { upsert: async () => ({}) },
        auditLog: { create: async () => ({}) },
      }),
    } as unknown as PrismaClient;
    const app = express();
    app.use(createEmailOAuthRouter(
      prisma,
      ((_request, _response, next) => next()) as RequestHandler,
      async (provider, operation, identity) => {
        quotaIdentities.push({ provider, operation, account: identity.account });
      },
    ));
    const server: Server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const response = await originalFetch(
        `http://127.0.0.1:${address.port}/oauth/google/callback?state=${encodeURIComponent(state)}&code=authorization-code`,
        { redirect: "manual" },
      );
      assert.equal(response.status, 303);
      assert.match(response.headers.get("location") ?? "", /Provider\+account\+capacity\+reached/);
      assert.equal(accountCreated, false);
      assert.equal(acquiredLockKey, "tenant-a:agent-a:gmail");
      assert.deepEqual(transactionOrder, ["lock", "capacity-count"]);
      assert.deepEqual(quotaIdentities, [
        { provider: "gmail", operation: "oauth.token.exchange", account: "oauth-setup:gmail" },
        { provider: "gmail", operation: "profile.verify", account: "oauth-setup:gmail" },
      ]);
    } finally {
      globalThis.fetch = originalFetch;
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("updates a mailbox that appeared after the pre-transaction lookup instead of creating a duplicate", async () => {
    const originalFetch = globalThis.fetch;
    const stateSecret = "test-oauth-state-secret-with-more-than-thirty-two-characters";
    const encryptionKey = Buffer.alloc(32, 9);
    process.env.MAX_ACCOUNTS_PER_PROVIDER_PER_AGENT = "1";
    process.env.OAUTH_STATE_SECRET = stateSecret;
    process.env.TOKEN_ENCRYPTION_KEY = encryptionKey.toString("base64");
    process.env.TOKEN_ENCRYPTION_KEY_ID = "test-key";
    process.env.GOOGLE_CLIENT_ID = "google-client";
    process.env.GOOGLE_CLIENT_SECRET = "google-secret";
    process.env.GOOGLE_REDIRECT_URI = "https://example.test/api/v1/oauth/google/callback";
    process.env.APP_BASE_URL = "http://localhost:5173";
    const { state } = createOAuthState({ tenantId: "tenant-a", agentId: "agent-a" }, stateSecret);
    const codeVerifierCipher = Buffer.from(JSON.stringify(encryptSecret("test-pkce-verifier", encryptionKey, "test-key")));
    const appearedAccount = {
      id: "mailbox-created-by-parallel-callback",
      tenantId: "tenant-a",
      agentId: "agent-a",
      status: "RECONNECT_REQUIRED",
    };
    const events: string[] = [];
    let createCalled = false;
    let updateCalled = false;
    globalThis.fetch = async (input) => {
      const url = String(input);
      if (url === "https://oauth2.googleapis.com/token") {
        return new Response(JSON.stringify({ access_token: "test-access-token", expires_in: 3600, scope: "gmail.readonly" }), { status: 200 });
      }
      if (url === "https://gmail.googleapis.com/gmail/v1/users/me/profile") {
        return new Response(JSON.stringify({ emailAddress: "mailbox@example.test" }), { status: 200 });
      }
      return new Response("unexpected request", { status: 404 });
    };
    const prisma = {
      oAuthAttempt: {
        findFirst: async () => ({
          id: "attempt-race", tenantId: "tenant-a", agentId: "agent-a", provider: "GMAIL",
          codeVerifierCipher, expiresAt: new Date(Date.now() + 60_000), usedAt: null,
        }),
        updateMany: async () => ({ count: 1 }),
      },
      channelAccount: { findUnique: async () => null },
      $transaction: async (callback: (tx: unknown) => Promise<unknown>) => callback({
        oAuthAttempt: { updateMany: async () => ({ count: 1 }) },
        $queryRawUnsafe: async (_query: string, lockKey: string) => {
          events.push("lock:" + lockKey);
          return [];
        },
        channelAccount: {
          findUnique: async (args: { where: { provider_externalAccountId: { provider: string; externalAccountId: string } } }) => {
            assert.deepEqual(args.where.provider_externalAccountId, {
              provider: "GMAIL",
              externalAccountId: "mailbox@example.test",
            });
            events.push("identity-reread");
            return appearedAccount;
          },
          count: async () => {
            events.push("capacity-count");
            return 1;
          },
          update: async (args: { where: { id: string }; data: { status: string } }) => {
            assert.equal(args.where.id, appearedAccount.id);
            assert.equal(args.data.status, "CONNECTED");
            updateCalled = true;
            events.push("account-update");
            return { ...appearedAccount, status: "CONNECTED" };
          },
          create: async () => {
            createCalled = true;
            throw new Error("duplicate mailbox create must not run");
          },
        },
        encryptedCredential: {
          findUnique: async () => null,
          upsert: async () => { events.push("credential-upsert"); return {}; },
        },
        auditLog: { create: async () => { events.push("audit-create"); return {}; } },
      }),
    } as unknown as PrismaClient;
    const app = express();
    app.use(createEmailOAuthRouter(prisma, ((_request, _response, next) => next()) as RequestHandler));
    const server: Server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const response = await originalFetch(
        `http://127.0.0.1:${address.port}/oauth/google/callback?state=${encodeURIComponent(state)}&code=authorization-code`,
        { redirect: "manual" },
      );
      assert.equal(response.status, 303);
      assert.match(response.headers.get("location") ?? "", /connected=gmail/);
      assert.equal(createCalled, false);
      assert.equal(updateCalled, true);
      assert.deepEqual(events, [
        "lock:tenant-a:agent-a:gmail",
        "identity-reread",
        "account-update",
        "credential-upsert",
        "audit-create",
      ]);
    } finally {
      globalThis.fetch = originalFetch;
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });


  it("keeps provider callbacks public while requiring authentication to initiate OAuth", async () => {
    const unauthorized: RequestHandler = (_request, response) => {
      response.status(401).json({ error: "Authentication required" });
    };
    const app = express();
    const prisma = {} as PrismaClient;
    app.use(createEmailOAuthRouter(prisma, unauthorized));
    // This represents the API-wide authenticated-route gate that follows the public callback router.
    app.use(unauthorized);
    const server: Server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const callback = await fetch(`http://127.0.0.1:${address.port}/oauth/google/callback`);
      assert.equal(callback.status, 400, "callback reaches OAuth state validation without an app bearer token");

      const connect = await fetch(`http://127.0.0.1:${address.port}/agents/agent-a/providers/gmail/connect`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      assert.equal(connect.status, 401, "OAuth initiation remains authenticated");
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

});
