import assert from "node:assert/strict";
import express, { type RequestHandler } from "express";
import { createServer, type Server } from "node:http";
import type { PrismaClient } from "@prisma/client";
import { afterEach, describe, it } from "node:test";
import { createOAuthState } from "../src/email/oauth.js";
import { createEmailOAuthRouter } from "../src/email/oauth-routes.js";
import { ProviderRateLimitError } from "../src/email/http-response.js";
import { ProviderQuotaUnavailableError } from "../src/security/provider-quota.js";
import { encryptSecret } from "../src/security/token-crypto.js";

const names = [
  "OAUTH_STATE_SECRET", "TOKEN_ENCRYPTION_KEY", "TOKEN_ENCRYPTION_KEY_ID",
  "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "GOOGLE_REDIRECT_URI",
  "APP_BASE_URL", "MAX_ACCOUNTS_PER_PROVIDER_PER_AGENT",
] as const;
const original = Object.fromEntries(names.map((name) => [name, process.env[name]]));
const originalFetch = globalThis.fetch;

afterEach(() => {
  for (const name of names) {
    const value = original[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  globalThis.fetch = originalFetch;
});

describe("email OAuth profile retry", () => {
  it("reuses encrypted tokens after profile throttling without exchanging the authorization code twice", async () => {
    const stateSecret = "test-oauth-state-secret-with-more-than-thirty-two-characters";
    const encryptionKey = Buffer.alloc(32, 7);
    process.env.OAUTH_STATE_SECRET = stateSecret;
    process.env.TOKEN_ENCRYPTION_KEY = encryptionKey.toString("base64");
    process.env.TOKEN_ENCRYPTION_KEY_ID = "test-key";
    process.env.GOOGLE_CLIENT_ID = "google-client";
    process.env.GOOGLE_CLIENT_SECRET = "google-secret";
    process.env.GOOGLE_REDIRECT_URI = "https://example.test/api/v1/oauth/google/callback";
    process.env.APP_BASE_URL = "http://localhost:5173";
    process.env.MAX_ACCOUNTS_PER_PROVIDER_PER_AGENT = "10";

    const { state } = createOAuthState({ tenantId: "tenant-a", agentId: "agent-a" }, stateSecret);
    const codeVerifierCipher = Buffer.from(JSON.stringify(encryptSecret("test-pkce-verifier", encryptionKey, "test-key")));
    const attempt: Record<string, unknown> = {
      id: "attempt-a",
      tenantId: "tenant-a",
      agentId: "agent-a",
      provider: "GMAIL",
      codeVerifierCipher,
      expiresAt: new Date(Date.now() + 60_000),
      usedAt: null,
      accessTokenCipher: null,
      refreshTokenCipher: null,
      tokenExpiresAt: null,
      tokenScopes: [],
    };
    let tokenExchanges = 0;
    let profileLookups = 0;
    const quotaCalls: Array<{ provider: string; operation: string; tenant: string; account: string }> = [];
    let accountCreated = false;

    globalThis.fetch = async (input) => {
      const url = String(input);
      if (url === "https://oauth2.googleapis.com/token") {
        tokenExchanges += 1;
        return new Response(JSON.stringify({
          access_token: "oauth-access-token",
          refresh_token: "oauth-refresh-token",
          expires_in: 3600,
          scope: "gmail.readonly",
        }), { status: 200 });
      }
      if (url === "https://gmail.googleapis.com/gmail/v1/users/me/profile") {
        profileLookups += 1;
        if (profileLookups === 1) {
          return new Response(JSON.stringify({ error: "rate limited" }), {
            status: 429,
            headers: { "Retry-After": "23" },
          });
        }
        return new Response(JSON.stringify({ emailAddress: "mailbox@example.test" }), { status: 200 });
      }
      return new Response("unexpected request", { status: 404 });
    };

    const prisma = {
      oAuthAttempt: {
        findFirst: async () => attempt,
        updateMany: async (args: { data: Record<string, unknown> }) => {
          Object.assign(attempt, args.data);
          return { count: 1 };
        },
      },
      channelAccount: { findUnique: async () => null },
      $transaction: async (callback: (tx: unknown) => Promise<unknown>) => callback({
        oAuthAttempt: { updateMany: async (args: { data: Record<string, unknown> }) => { Object.assign(attempt, args.data); return { count: 1 }; } },
        $queryRawUnsafe: async () => [],
        channelAccount: {
          findUnique: async () => null,
          count: async () => 0,
          create: async () => {
            accountCreated = true;
            return { id: "account-a" };
          },
        },
        encryptedCredential: {
          findUnique: async () => null,
          upsert: async () => ({}),
        },
        auditLog: { create: async () => ({}) },
      }),
    } as unknown as PrismaClient;
    const app = express();
    app.use(createEmailOAuthRouter(prisma, ((_request, _response, next) => next()) as RequestHandler, async (provider, operation, identity) => {
      quotaCalls.push({ provider, operation, tenant: identity.tenant, account: identity.account });
    }));
    const server: Server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const callbackUrl = `http://127.0.0.1:${address.port}/oauth/google/callback?state=${encodeURIComponent(state)}&code=authorization-code`;

      const first = await originalFetch(callbackUrl, { redirect: "manual" });
      assert.equal(first.status, 429);
      assert.equal(first.headers.get("retry-after"), "23");
      assert.ok(attempt.accessTokenCipher instanceof Uint8Array);
      assert.equal(tokenExchanges, 1);
      assert.equal(profileLookups, 1);
      assert.deepEqual(quotaCalls.map((call) => [call.provider, call.operation]), [
        ["gmail", "oauth.token.exchange"],
        ["gmail", "profile.verify"],
      ]);
      assert.equal(quotaCalls[0]?.tenant, "tenant-a");
      assert.equal(quotaCalls[0]?.account, quotaCalls[1]?.account, "both gates use the same non-secret OAuth attempt identity");
      assert.equal(accountCreated, false);

      const retry = await originalFetch(callbackUrl, { redirect: "manual" });
      assert.equal(retry.status, 303);
      assert.match(retry.headers.get("location") ?? "", /connected=gmail/);
      assert.equal(tokenExchanges, 1, "a consumed authorization code must not be exchanged again");
      assert.equal(profileLookups, 2);
      assert.equal(quotaCalls.filter((call) => call.operation === "oauth.token.exchange").length, 1);
      assert.equal(quotaCalls.filter((call) => call.operation === "profile.verify").length, 2, "each profile retry is gated before provider I/O");
      assert.equal(accountCreated, true);
      assert.equal(attempt.accessTokenCipher, null, "temporary OAuth token checkpoint is cleared after success");
      assert.equal(attempt.refreshTokenCipher, null);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("clears checkpointed tokens and requires reconnection after a permanent profile authorization rejection", async () => {
    const stateSecret = "test-oauth-state-secret-with-more-than-thirty-two-characters";
    const encryptionKey = Buffer.alloc(32, 8);
    process.env.OAUTH_STATE_SECRET = stateSecret;
    process.env.TOKEN_ENCRYPTION_KEY = encryptionKey.toString("base64");
    process.env.TOKEN_ENCRYPTION_KEY_ID = "test-key";
    process.env.GOOGLE_CLIENT_ID = "google-client";
    process.env.GOOGLE_CLIENT_SECRET = "google-secret";
    process.env.GOOGLE_REDIRECT_URI = "https://example.test/api/v1/oauth/google/callback";
    process.env.APP_BASE_URL = "http://localhost:5173";

    const { state } = createOAuthState({ tenantId: "tenant-a", agentId: "agent-a" }, stateSecret);
    const attempt: Record<string, unknown> = {
      id: "attempt-auth-rejected",
      tenantId: "tenant-a",
      agentId: "agent-a",
      provider: "GMAIL",
      codeVerifierCipher: Buffer.from(JSON.stringify(encryptSecret("test-pkce-verifier", encryptionKey, "test-key"))),
      expiresAt: new Date(Date.now() + 60_000),
      usedAt: new Date(),
      accessTokenCipher: Buffer.from(JSON.stringify(encryptSecret("expired-access-token", encryptionKey, "test-key"))),
      refreshTokenCipher: Buffer.from(JSON.stringify(encryptSecret("expired-refresh-token", encryptionKey, "test-key"))),
      tokenExpiresAt: new Date(Date.now() + 60_000),
      tokenScopes: ["gmail.readonly"],
    };
    let profileLookups = 0;
    let tokenExchanges = 0;
    const prisma = {
      oAuthAttempt: {
        findFirst: async () => attempt,
        updateMany: async (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
          Object.assign(attempt, args.data);
          return { count: 1 };
        },
      },
      channelAccount: { findUnique: async () => null },
    } as unknown as PrismaClient;

    globalThis.fetch = async (input) => {
      const url = String(input);
      if (url === "https://oauth2.googleapis.com/token") {
        tokenExchanges += 1;
        return new Response(JSON.stringify({ access_token: "unexpected" }), { status: 200 });
      }
      if (url === "https://gmail.googleapis.com/gmail/v1/users/me/profile") {
        profileLookups += 1;
        return new Response(JSON.stringify({ error: "invalid credentials" }), { status: 401 });
      }
      return new Response("unexpected request", { status: 404 });
    };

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
      const location = new URL(response.headers.get("location") ?? "http://localhost/");
      assert.match(location.searchParams.get("error") ?? "", /Reconnect the mailbox/);
      assert.equal(profileLookups, 1);
      assert.equal(tokenExchanges, 0, "the consumed authorization code is not exchanged again");
      assert.equal(attempt.accessTokenCipher, null);
      assert.equal(attempt.refreshTokenCipher, null);
      assert.equal(attempt.tokenExpiresAt, null);
      assert.deepEqual(attempt.tokenScopes, []);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("blocks OAuth token exchange before provider I/O when its quota gate denies", async () => {
    const stateSecret = "test-oauth-state-secret-with-more-than-thirty-two-characters";
    const encryptionKey = Buffer.alloc(32, 11);
    process.env.OAUTH_STATE_SECRET = stateSecret;
    process.env.TOKEN_ENCRYPTION_KEY = encryptionKey.toString("base64");
    process.env.TOKEN_ENCRYPTION_KEY_ID = "test-key";
    process.env.GOOGLE_CLIENT_ID = "google-client";
    process.env.GOOGLE_CLIENT_SECRET = "google-secret";
    process.env.GOOGLE_REDIRECT_URI = "https://example.test/api/v1/oauth/google/callback";
    process.env.APP_BASE_URL = "http://localhost:5173";
    const { state } = createOAuthState({ tenantId: "tenant-a", agentId: "agent-a" }, stateSecret);
    const attempt: Record<string, unknown> = {
      id: "attempt-quota-denied",
      tenantId: "tenant-a",
      agentId: "agent-a",
      provider: "GMAIL",
      stateHash: "signed-attempt-hash",
      codeVerifierCipher: Buffer.from(JSON.stringify(encryptSecret("test-pkce-verifier", encryptionKey, "test-key"))),
      expiresAt: new Date(Date.now() + 60_000),
      usedAt: null,
      accessTokenCipher: null,
      refreshTokenCipher: null,
      tokenExpiresAt: null,
      tokenScopes: [],
    };
    let providerRequests = 0;
    let gateIdentity: { provider: string; operation: string; tenant: string; account: string } | undefined;
    globalThis.fetch = async () => {
      providerRequests += 1;
      return new Response("unexpected provider request", { status: 500 });
    };
    const prisma = {
      oAuthAttempt: {
        findFirst: async () => attempt,
        updateMany: async (args: { data: Record<string, unknown> }) => {
          Object.assign(attempt, args.data);
          return { count: 1 };
        },
      },
    } as unknown as PrismaClient;
    const app = express();
    app.use(createEmailOAuthRouter(
      prisma,
      ((_request, _response, next) => next()) as RequestHandler,
      async (provider, operation, identity) => {
        gateIdentity = { provider, operation, ...identity };
        throw new ProviderRateLimitError("Gmail OAuth", "17", "test quota denial");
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
      assert.equal(response.status, 429);
      assert.equal(response.headers.get("retry-after"), "17");
      assert.deepEqual(gateIdentity, {
        provider: "gmail",
        operation: "oauth.token.exchange",
        tenant: "tenant-a",
        account: "signed-attempt-hash",
      });
      assert.equal(providerRequests, 0, "quota denial must happen before token exchange network I/O");
      assert.equal(attempt.accessTokenCipher, null);
      assert.equal(attempt.usedAt, null, "quota denial must release the one-time callback claim");
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });


  it("releases the OAuth callback claim when the quota service is unavailable", async () => {
    const stateSecret = "test-oauth-state-secret-with-more-than-thirty-two-characters";
    const encryptionKey = Buffer.alloc(32, 13);
    process.env.OAUTH_STATE_SECRET = stateSecret;
    process.env.TOKEN_ENCRYPTION_KEY = encryptionKey.toString("base64");
    process.env.TOKEN_ENCRYPTION_KEY_ID = "test-key";
    process.env.GOOGLE_CLIENT_ID = "google-client";
    process.env.GOOGLE_CLIENT_SECRET = "google-secret";
    process.env.GOOGLE_REDIRECT_URI = "https://example.test/api/v1/oauth/google/callback";
    const { state } = createOAuthState({ tenantId: "tenant-a", agentId: "agent-a" }, stateSecret);
    const attempt: Record<string, unknown> = {
      id: "attempt-quota-unavailable",
      tenantId: "tenant-a",
      agentId: "agent-a",
      provider: "GMAIL",
      stateHash: "signed-attempt-hash",
      codeVerifierCipher: Buffer.from(JSON.stringify(encryptSecret("test-pkce-verifier", encryptionKey, "test-key"))),
      expiresAt: new Date(Date.now() + 60_000),
      usedAt: null,
      accessTokenCipher: null,
      refreshTokenCipher: null,
      tokenExpiresAt: null,
      tokenScopes: [],
    };
    let providerRequests = 0;
    globalThis.fetch = async () => {
      providerRequests += 1;
      return new Response("unexpected provider request", { status: 500 });
    };
    const prisma = {
      oAuthAttempt: {
        findFirst: async () => attempt,
        updateMany: async (args: { data: Record<string, unknown> }) => {
          Object.assign(attempt, args.data);
          return { count: 1 };
        },
      },
    } as unknown as PrismaClient;
    const app = express();
    app.use(createEmailOAuthRouter(
      prisma,
      ((_request, _response, next) => next()) as RequestHandler,
      async () => { throw new ProviderQuotaUnavailableError("gmail"); },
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
      assert.equal(response.status, 503);
      assert.equal(attempt.usedAt, null, "transient quota-service outage must not consume the callback attempt");
      assert.equal(providerRequests, 0, "quota-service outage must happen before provider token exchange");
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

});
