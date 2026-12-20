import assert from "node:assert/strict";
import express, { type RequestHandler } from "express";
import type { PrismaClient } from "@prisma/client";
import { encryptSecret } from "../src/security/token-crypto.js";
import { createServer, type Server } from "node:http";
import { afterEach, describe, it } from "node:test";
import { createLinkedInRouter, markLinkedInReconnectRequired, markLinkedInPostAccepted, markLinkedInPostOutcomeUnknown, reserveLinkedInPost } from "../src/channels/linkedin-routes.js";
import { ProviderRateLimitError } from "../src/email/http-response.js";
import { ProviderQuotaUnavailableError } from "../src/security/provider-quota.js";
import { createOAuthState } from "../src/email/oauth.js";

const originalAppBaseUrl = process.env.APP_BASE_URL;
const originalEncryptionKey = process.env.TOKEN_ENCRYPTION_KEY;
const originalKeyId = process.env.TOKEN_ENCRYPTION_KEY_ID;
const originalOAuthSecret = process.env.OAUTH_STATE_SECRET;
const originalLinkedInClientId = process.env.LINKEDIN_CLIENT_ID;
const originalLinkedInClientSecret = process.env.LINKEDIN_CLIENT_SECRET;
const originalLinkedInRedirectUri = process.env.LINKEDIN_REDIRECT_URI;
const authContext = { userId: "user-a", tenantId: "tenant-a", sessionId: "session-a", email: "a@example.test" };

async function requestCallback(query: string) {
  const app = express();
  const prisma = {} as PrismaClient;
  app.use(createLinkedInRouter(prisma, (_request, _response, next) => next()));
  const server: Server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Test server did not bind to a TCP port");
  try {
    return await fetch(`http://127.0.0.1:${address.port}/oauth/linkedin/callback${query}`, {
      redirect: "manual",
    });
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

afterEach(() => {
  if (originalAppBaseUrl === undefined) delete process.env.APP_BASE_URL;
  else process.env.APP_BASE_URL = originalAppBaseUrl;
  if (originalEncryptionKey === undefined) delete process.env.TOKEN_ENCRYPTION_KEY;
  else process.env.TOKEN_ENCRYPTION_KEY = originalEncryptionKey;
  if (originalKeyId === undefined) delete process.env.TOKEN_ENCRYPTION_KEY_ID;
  else process.env.TOKEN_ENCRYPTION_KEY_ID = originalKeyId;
  if (originalOAuthSecret === undefined) delete process.env.OAUTH_STATE_SECRET;
  else process.env.OAUTH_STATE_SECRET = originalOAuthSecret;
  if (originalLinkedInClientId === undefined) delete process.env.LINKEDIN_CLIENT_ID;
  else process.env.LINKEDIN_CLIENT_ID = originalLinkedInClientId;
  if (originalLinkedInClientSecret === undefined) delete process.env.LINKEDIN_CLIENT_SECRET;
  else process.env.LINKEDIN_CLIENT_SECRET = originalLinkedInClientSecret;
  if (originalLinkedInRedirectUri === undefined) delete process.env.LINKEDIN_REDIRECT_URI;
  else process.env.LINKEDIN_REDIRECT_URI = originalLinkedInRedirectUri;
});

describe("LinkedIn OAuth callback browser redirects", () => {
  it("redirects callbacks missing authorization code or state back to the app", async () => {
    process.env.APP_BASE_URL = "https://workspace.example.test";
    const response = await requestCallback("?state=signed-state");
    assert.equal(response.status, 303);
    const destination = new URL(response.headers.get("location")!);
    assert.equal(destination.origin, "https://workspace.example.test");
    assert.match(destination.searchParams.get("error") ?? "", /incomplete/i);
  });

  it("redirects provider-denied authorization responses back to the app", async () => {
    process.env.APP_BASE_URL = "https://workspace.example.test";
    const response = await requestCallback("?error=access_denied&error_description=User%20cancelled");
    assert.equal(response.status, 303);
    const destination = new URL(response.headers.get("location")!);
    assert.equal(destination.origin, "https://workspace.example.test");
    assert.match(destination.searchParams.get("error") ?? "", /cancelled or denied/i);
  });

  it("redirects callbacks with an empty query back to the app", async () => {
    process.env.APP_BASE_URL = "https://workspace.example.test";
    const response = await requestCallback("");
    assert.equal(response.status, 303);
    const destination = new URL(response.headers.get("location")!);
    assert.match(destination.searchParams.get("error") ?? "", /incomplete/i);
  });

  it("rejects tampered OAuth state without exposing a raw API error", async () => {
    process.env.APP_BASE_URL = "https://workspace.example.test";
    const response = await requestCallback("?state=forged-state&code=authorization-code");
    assert.equal(response.status, 303);
    const destination = new URL(response.headers.get("location")!);
    assert.equal(destination.origin, "https://workspace.example.test");
    assert.match(destination.searchParams.get("error") ?? "", /connection failed/i);
  });
});


describe("LinkedIn OAuth callback quota enforcement", () => {
  it("stops before profile lookup when the callback quota gate denies verification", async () => {
    const secret = "test-oauth-state-secret-with-at-least-32-characters";
    process.env.OAUTH_STATE_SECRET = secret;
    process.env.LINKEDIN_CLIENT_ID = "linkedin-client";
    process.env.LINKEDIN_CLIENT_SECRET = "linkedin-client-secret";
    process.env.LINKEDIN_REDIRECT_URI = "https://api.example.test/api/v1/oauth/linkedin/callback";
    process.env.APP_BASE_URL = "https://workspace.example.test";
    const { state } = createOAuthState({ tenantId: "tenant-a", agentId: "agent-a" }, secret);
    let providerCalls = 0;
    let quotaCalls = 0;
    const quotaOperations: string[] = [];
    const prisma = {
      oAuthAttempt: {
        findFirst: async () => ({ id: "attempt-a" }),
        updateMany: async () => ({ count: 1 }),
      },
    } as unknown as PrismaClient;
    const app = express();
    app.use(createLinkedInRouter(
      prisma,
      (_request, _response, next) => next(),
      async () => {
        providerCalls += 1;
        return new Response(JSON.stringify({ access_token: "linkedin-access-token", expires_in: 3600 }), {
          status: 200, headers: { "content-type": "application/json" },
        });
      },
      async (provider, operation) => {
        quotaCalls += 1;
        quotaOperations.push(operation);
        assert.equal(provider, "linkedin");
        if (operation === "profile.verify") throw new ProviderQuotaUnavailableError("linkedin");
      },
    ));
    const server: Server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const response = await fetch("http://127.0.0.1:" + address.port + "/oauth/linkedin/callback?state=" + encodeURIComponent(state) + "&code=authorization-code", {
        redirect: "manual",
      });
      assert.equal(response.status, 303);
      assert.equal(providerCalls, 1, "only the token exchange may reach LinkedIn");
      assert.equal(quotaCalls, 2);
      assert.deepEqual(quotaOperations, ["oauth.token.exchange", "profile.verify"]);
      const destination = new URL(response.headers.get("location")!);
      assert.match(destination.searchParams.get("error") ?? "", /temporarily unavailable/i);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});

describe("LinkedIn connection verification quota enforcement", () => {
  it("denies profile verification before calling LinkedIn", async () => {
    let providerCalls = 0;
    let quotaArgs: unknown[] = [];
    const prisma = { agent: { findFirst: async () => ({ id: "agent-a" }) } } as unknown as PrismaClient;
    const auth: RequestHandler = (request, _response, next) => {
      Object.assign(request, { auth: authContext });
      next();
    };
    const app = express();
    app.use(express.json());
    app.use(createLinkedInRouter(
      prisma,
      auth,
      async () => { providerCalls += 1; return new Response("{}", { status: 200 }); },
      async (...args) => {
        quotaArgs = args;
        throw new ProviderRateLimitError("LinkedIn", "31", "Configured quota exceeded");
      },
    ));
    const server: Server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const response = await fetch("http://127.0.0.1:" + address.port + "/agents/agent-a/providers/linkedin/connect-token", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ accessToken: "a-valid-linkedin-access-token-long-enough" }),
      });
      assert.equal(response.status, 429);
      assert.equal(response.headers.get("retry-after"), "31");
      assert.deepEqual(quotaArgs.slice(0, 2), ["linkedin", "profile.verify"]);
      assert.equal(providerCalls, 0);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});


  it("fails closed when quota infrastructure is unavailable before LinkedIn profile lookup", async () => {
    let providerCalls = 0;
    const prisma = { agent: { findFirst: async () => ({ id: "agent-a" }) } } as unknown as PrismaClient;
    const auth: RequestHandler = (request, _response, next) => {
      Object.assign(request, { auth: authContext });
      next();
    };
    const app = express();
    app.use(express.json());
    app.use(createLinkedInRouter(
      prisma,
      auth,
      async () => { providerCalls += 1; return new Response("{}", { status: 200 }); },
      async () => { throw new ProviderQuotaUnavailableError("linkedin"); },
    ));
    const server: Server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const response = await fetch("http://127.0.0.1:" + address.port + "/agents/agent-a/providers/linkedin/connect-token", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ accessToken: "a-valid-linkedin-access-token-long-enough" }),
      });
      assert.equal(response.status, 503);
      assert.equal(providerCalls, 0);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });


describe("LinkedIn OAuth token-exchange quota enforcement", () => {
  it("denies token exchange before contacting LinkedIn", async () => {
    const secret = "test-oauth-state-secret-with-at-least-32-characters";
    process.env.OAUTH_STATE_SECRET = secret;
    process.env.LINKEDIN_CLIENT_ID = "linkedin-client";
    process.env.LINKEDIN_CLIENT_SECRET = "linkedin-client-secret";
    process.env.LINKEDIN_REDIRECT_URI = "https://api.example.test/api/v1/oauth/linkedin/callback";
    process.env.APP_BASE_URL = "https://workspace.example.test";
    const { state } = createOAuthState({ tenantId: "tenant-a", agentId: "agent-a" }, secret);
    let providerCalls = 0;
    const prisma = {
      oAuthAttempt: {
        findFirst: async () => ({ id: "attempt-a" }),
        updateMany: async () => ({ count: 1 }),
      },
    } as unknown as PrismaClient;
    const app = express();
    app.use(createLinkedInRouter(
      prisma,
      (_request, _response, next) => next(),
      async () => { providerCalls += 1; return new Response("{}", { status: 200 }); },
      async (provider, operation) => {
        assert.equal(provider, "linkedin");
        assert.equal(operation, "oauth.token.exchange");
        throw new ProviderRateLimitError("LinkedIn", "45", "Configured quota exceeded");
      },
    ));
    const server: Server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const response = await fetch("http://127.0.0.1:" + address.port + "/oauth/linkedin/callback?state=" + encodeURIComponent(state) + "&code=authorization-code", {
        redirect: "manual",
      });
      assert.equal(response.status, 303);
      assert.equal(providerCalls, 0);
      const destination = new URL(response.headers.get("location")!);
      assert.match(destination.searchParams.get("error") ?? "", /rate limiting connection setup/i);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});

describe("LinkedIn provider connection capacity locking", () => {
  it("acquires the provider lock before checking capacity for a new account", async () => {
    process.env.TOKEN_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
    process.env.TOKEN_ENCRYPTION_KEY_ID = "test-key";
    const events: string[] = [];
    const prisma = {
      agent: { findFirst: async () => ({ id: "agent-a" }) },
      channelAccount: { findUnique: async () => null },
      $transaction: async (callback: (tx: unknown) => Promise<unknown>) => callback({
        $queryRawUnsafe: async (_query: string, lockKey: string) => { events.push("lock"); assert.equal(lockKey, "tenant-a:agent-a:linkedin"); },
        channelAccount: {
          findUnique: async () => { events.push("account-status-read"); return null; },
          count: async () => { events.push("capacity-count"); return 0; },
          create: async () => { events.push("account-create"); return { id: "account-a", displayName: "Test Member" }; },
        },
        encryptedCredential: { upsert: async () => { events.push("credential-upsert"); return {}; } },
        auditLog: { create: async () => { events.push("audit-create"); return {}; } },
      }),
    } as unknown as PrismaClient;
    const auth: RequestHandler = (request, _response, next) => { Object.assign(request, { auth: authContext }); next(); };
    const app = express();
    app.use(express.json());
    app.use(createLinkedInRouter(prisma, auth, async () => new Response(JSON.stringify({
      sub: "linkedin-member-123", name: "Test Member", email: "member@example.test",
    }), { status: 200, headers: { "content-type": "application/json" } })));
    const server: Server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const response = await fetch("http://127.0.0.1:" + address.port + "/agents/agent-a/providers/linkedin/connect-token", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ accessToken: "a-valid-linkedin-access-token-long-enough" }),
      });
      assert.equal(response.status, 201);
      assert.deepEqual(events, ["lock", "capacity-count", "account-create", "credential-upsert", "audit-create"]);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("rechecks a previously connected account after the provider lock before capacity", async () => {
    process.env.TOKEN_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
    process.env.TOKEN_ENCRYPTION_KEY_ID = "test-key";
    const events: string[] = [];
    const prisma = {
      agent: { findFirst: async () => ({ id: "agent-a" }) },
      channelAccount: {
        findUnique: async () => ({ id: "account-a", tenantId: "tenant-a", agentId: "agent-a", status: "CONNECTED" }),
      },
      $transaction: async (callback: (tx: unknown) => Promise<unknown>) => callback({
        $queryRawUnsafe: async (_query: string, lockKey: string) => { events.push("lock"); assert.equal(lockKey, "tenant-a:agent-a:linkedin"); },
        channelAccount: {
          findUnique: async () => { events.push("account-status-read"); return { status: "DISCONNECTED" }; },
          count: async () => { events.push("capacity-count"); return 0; },
          update: async () => { events.push("account-update"); return { id: "account-a", displayName: "Test Member" }; },
        },
        encryptedCredential: { upsert: async () => { events.push("credential-upsert"); return {}; } },
        auditLog: { create: async () => { events.push("audit-create"); return {}; } },
      }),
    } as unknown as PrismaClient;
    const auth: RequestHandler = (request, _response, next) => { Object.assign(request, { auth: authContext }); next(); };
    const app = express();
    app.use(express.json());
    app.use(createLinkedInRouter(prisma, auth, async () => new Response(JSON.stringify({
      sub: "linkedin-member-123", name: "Test Member", email: "member@example.test",
    }), { status: 200, headers: { "content-type": "application/json" } })));
    const server: Server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const response = await fetch("http://127.0.0.1:" + address.port + "/agents/agent-a/providers/linkedin/connect-token", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ accessToken: "a-valid-linkedin-access-token-long-enough" }),
      });
      assert.equal(response.status, 201);
      assert.deepEqual(events, ["lock", "account-status-read", "capacity-count", "account-update", "credential-upsert", "audit-create"]);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});


describe("LinkedIn reconnect-required state transitions", () => {
  it("takes the disconnect-compatible provider lock and only updates a connected account", async () => {
    const events: string[] = [];
    let updateArgs: unknown;
    const prisma = {
      $transaction: async (callback: (tx: unknown) => Promise<unknown>) => callback({
        $queryRawUnsafe: async (_query: string, lockKey: string) => {
          events.push("lock");
          assert.equal(lockKey, "tenant-a:agent-a:linkedin");
        },
        channelAccount: {
          updateMany: async (args: unknown) => {
            events.push("conditional-status-update");
            updateArgs = args;
            return { count: 1 };
          },
        },
      }),
    } as unknown as PrismaClient;
    const changed = await markLinkedInReconnectRequired(prisma, {
      id: "account-a", tenantId: "tenant-a", agentId: "agent-a",
    });
    assert.equal(changed, true);
    assert.deepEqual(events, ["lock", "conditional-status-update"]);
    assert.deepEqual(updateArgs, {
      where: {
        id: "account-a", tenantId: "tenant-a", agentId: "agent-a",
        provider: "LINKEDIN", status: "CONNECTED",
      },
      data: { status: "RECONNECT_REQUIRED" },
    });
  });

  it("leaves an account unchanged when disconnect already won the race", async () => {
    let updateArgs: unknown;
    const prisma = {
      $transaction: async (callback: (tx: unknown) => Promise<unknown>) => callback({
        $queryRawUnsafe: async (_query: string, lockKey: string) => {
          assert.equal(lockKey, "tenant-a:agent-a:linkedin");
        },
        channelAccount: {
          updateMany: async (args: unknown) => {
            updateArgs = args;
            return { count: 0 };
          },
        },
      }),
    } as unknown as PrismaClient;
    const changed = await markLinkedInReconnectRequired(prisma, {
      id: "account-a", tenantId: "tenant-a", agentId: "agent-a",
    });
    assert.equal(changed, false);
    assert.deepEqual(updateArgs, {
      where: {
        id: "account-a", tenantId: "tenant-a", agentId: "agent-a",
        provider: "LINKEDIN", status: "CONNECTED",
      },
      data: { status: "RECONNECT_REQUIRED" },
    });
  });
});


describe("LinkedIn organization media request size boundary", () => {
  it("rejects JSON above the scoped 12 MiB parser limit before account lookup", async () => {
    let accountLookups = 0;
    const prisma = {
      channelAccount: {
        findFirst: async () => { accountLookups += 1; return null; },
      },
    } as unknown as PrismaClient;
    const auth: RequestHandler = (request, _response, next) => {
      Object.assign(request, { auth: authContext });
      next();
    };
    const app = express();
    app.use(
      "/api/v1/agents/:agentId/channels/:accountId/linkedin/organizations/:organizationId/media",
      express.json({ limit: "12mb" }),
    );
    app.use("/api/v1", createLinkedInRouter(prisma, auth));
    app.use((error: unknown, _request: express.Request, response: express.Response, next: express.NextFunction) => {
      if (response.headersSent) { next(error); return; }
      const status = typeof error === "object" && error !== null && "status" in error &&
        typeof error.status === "number" ? error.status : 500;
      response.status(status === 413 ? 413 : 500).json({
        error: status === 413 ? "Request body is too large" : "Internal server error",
      });
    });
    const server: Server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const response = await fetch(
        `http://127.0.0.1:${address.port}/api/v1/agents/agent-a/channels/account-a/linkedin/organizations/123/media`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ imageBase64: "A".repeat(12 * 1024 * 1024 + 1), mimeType: "image/png" }),
        },
      );
      assert.equal(response.status, 413);
      assert.deepEqual(await response.json(), { error: "Request body is too large" });
      assert.equal(accountLookups, 0);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});


describe("LinkedIn post delivery idempotency", () => {
  const account = { id: "account-a", tenantId: "tenant-a", agentId: "agent-a" };

  it("reserves a new idempotency key before provider publication", async () => {
    let createArgs: unknown;
    const prisma = {
      outboundDelivery: {
        findUnique: async () => null,
        create: async (args: unknown) => { createArgs = args; return {}; },
      },
    } as unknown as PrismaClient;
    assert.equal(await reserveLinkedInPost(prisma, account, "linkedin-key-0001"), "reserved");
    assert.deepEqual(createArgs, {
      data: {
        tenantId: "tenant-a", agentId: "agent-a", channelAccountId: "account-a",
        idempotencyKey: "linkedin-key-0001", status: "PROCESSING",
      },
    });
  });

  it("replays a completed post without allowing another provider call", async () => {
    const prisma = {
      outboundDelivery: {
        findUnique: async () => ({ id: "delivery-a", status: "SENT", externalMessageId: "urn:li:share:123" }),
        create: async () => { assert.fail("completed idempotency key must not be recreated"); },
        updateMany: async () => { assert.fail("completed idempotency key must not be reclaimed"); },
      },
    } as unknown as PrismaClient;
    assert.equal(await reserveLinkedInPost(prisma, account, "linkedin-key-0001"), "sent");
  });

  it("never releases a reservation that already contains a provider post ID", async () => {
    const prisma = {
      outboundDelivery: {
        findUnique: async () => ({ id: "delivery-a", status: "FAILED", externalMessageId: "urn:li:share:accepted" }),
        create: async () => { assert.fail("provider-accepted reservation must not be recreated"); },
        updateMany: async () => { assert.fail("provider-accepted reservation must not be reclaimed"); },
      },
    } as unknown as PrismaClient;
    assert.equal(await reserveLinkedInPost(prisma, account, "linkedin-key-0001"), "conflict");
  });

  it("blocks retries while a provider outcome is unresolved", async () => {
    const prisma = {
      outboundDelivery: {
        findUnique: async () => ({ id: "delivery-a", status: "PROCESSING", externalMessageId: null }),
        create: async () => { assert.fail("processing reservation must not be recreated"); },
        updateMany: async () => { assert.fail("unknown outcome must not be reclaimed"); },
      },
    } as unknown as PrismaClient;
    assert.equal(await reserveLinkedInPost(prisma, account, "linkedin-key-0001"), "conflict");
  });

  it("blocks reuse of a rate-limited idempotency key until the stored deadline", async () => {
    const retryAfterAt = new Date(Date.now() + 60_000);
    const prisma = {
      outboundDelivery: {
        findUnique: async () => ({ id: "delivery-a", status: "FAILED", externalMessageId: null, retryAfterAt }),
        updateMany: async () => { assert.fail("rate-limited reservation must not be reclaimed before its deadline"); },
        create: async () => { assert.fail("rate-limited reservation must not be recreated"); },
      },
    } as unknown as PrismaClient;
    assert.equal(await reserveLinkedInPost(prisma, account, "linkedin-key-0001"), "rate_limited");
  });

  it("reclaims only a definitively failed reservation with compare-and-set", async () => {
    let updateArgs: unknown;
    const prisma = {
      outboundDelivery: {
        findUnique: async () => ({ id: "delivery-a", status: "FAILED", externalMessageId: null }),
        updateMany: async (args: unknown) => { updateArgs = args; return { count: 1 }; },
      },
    } as unknown as PrismaClient;
    assert.equal(await reserveLinkedInPost(prisma, account, "linkedin-key-0001"), "reserved");
    const update = updateArgs as { where: { id: string; status: string; OR: Array<{ retryAfterAt: null | { lte: Date } }> }; data: Record<string, unknown> };
    assert.equal(update.where.id, "delivery-a");
    assert.equal(update.where.status, "FAILED");
    assert.equal(update.where.OR.length, 2);
    assert.deepEqual(update.where.OR[0], { retryAfterAt: null });
    assert.ok(update.where.OR[1]?.retryAfterAt && "lte" in update.where.OR[1].retryAfterAt
      && update.where.OR[1].retryAfterAt.lte instanceof Date);
    assert.deepEqual(update.data, { status: "PROCESSING", errorCode: null, externalMessageId: null, retryAfterAt: null });
  });

  it("records the accepted LinkedIn post ID before non-critical audit logging", async () => {
    let updateArgs: unknown;
    const prisma = {
      outboundDelivery: {
        updateMany: async (args: unknown) => { updateArgs = args; return { count: 1 }; },
      },
    } as unknown as PrismaClient;
    await markLinkedInPostAccepted(prisma, "account-a", "linkedin-key-0001", "urn:li:share:123");
    assert.deepEqual(updateArgs, {
      where: { channelAccountId: "account-a", idempotencyKey: "linkedin-key-0001", status: "PROCESSING" },
      data: {
        status: "SENT", externalMessageId: "urn:li:share:123",
        errorCode: null, statusUpdatedAt: (updateArgs as { data: { statusUpdatedAt: Date } }).data.statusUpdatedAt,
      },
    });
    assert.ok((updateArgs as { data: { statusUpdatedAt: Date } }).data.statusUpdatedAt instanceof Date);
  });

  it("keeps ambiguous provider outcomes non-retryable", async () => {
    let updateArgs: unknown;
    const prisma = {
      outboundDelivery: {
        updateMany: async (args: unknown) => { updateArgs = args; return { count: 1 }; },
      },
    } as unknown as PrismaClient;
    await markLinkedInPostOutcomeUnknown(prisma, "account-a", "linkedin-key-0001");
    assert.deepEqual(updateArgs, {
      where: { channelAccountId: "account-a", idempotencyKey: "linkedin-key-0001", status: "PROCESSING" },
      data: { errorCode: "PROVIDER_OUTCOME_UNKNOWN" },
    });
  });
});


describe("LinkedIn member publishing accepted-post recovery", () => {
  it("does not report failure or publish again when audit logging fails after acceptance", async () => {
    const previousVersion = process.env.LINKEDIN_API_VERSION;
    process.env.TOKEN_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
    process.env.TOKEN_ENCRYPTION_KEY_ID = "test-key";
    process.env.LINKEDIN_API_VERSION = "202612";
    const encrypted = encryptSecret("linkedin-access-token", Buffer.alloc(32, 7), "test-key");
    const accessTokenCipher = Buffer.from(JSON.stringify(encrypted));
    const state: { delivery: { id: string; status: string; externalMessageId: string | null; errorCode: string | null } | null } = { delivery: null };
    let providerCalls = 0;
    const prisma = {
      channelAccount: {
        findFirst: async () => ({
          id: "account-a", tenantId: "tenant-a", agentId: "agent-a",
          externalAccountId: "linkedin-member-123", credential: { accessTokenCipher, expiresAt: null },
        }),
      },
      outboundDelivery: {
        findUnique: async () => state.delivery,
        create: async ({ data }: { data: { idempotencyKey: string } }) => {
          state.delivery = { id: "delivery-a", status: "PROCESSING", externalMessageId: null, errorCode: null };
          return state.delivery;
        },
        updateMany: async ({ where, data }: { where: { status?: string }; data: Record<string, unknown> }) => {
          if (where.status && state.delivery?.status !== where.status) return { count: 0 };
          if (state.delivery) Object.assign(state.delivery, data);
          return { count: state.delivery ? 1 : 0 };
        },
      },
      auditLog: {
        create: async () => { throw new Error("simulated audit database failure"); },
      },
    } as unknown as PrismaClient;
    const auth: RequestHandler = (request, _response, next) => {
      Object.assign(request, { auth: authContext });
      next();
    };
    const app = express();
    app.use(express.json());
    app.use(createLinkedInRouter(prisma, auth, async () => {
      providerCalls += 1;
      return new Response(null, { status: 201, headers: { "x-restli-id": "urn:li:share:accepted-123" } });
    }));
    const server: Server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const url = "http://127.0.0.1:" + address.port + "/agents/agent-a/channels/account-a/linkedin/posts";
      const send = () => fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "A single LinkedIn post", idempotencyKey: "linkedin-key-0001" }),
      });
      const first = await send();
      assert.equal(first.status, 201);
      const firstBody = await first.json() as { postId: string; acceptedAt: string };
      assert.equal(firstBody.postId, "urn:li:share:accepted-123");
      assert.ok(Number.isFinite(Date.parse(firstBody.acceptedAt)));
      assert.equal(state.delivery?.status, "SENT");
      assert.equal(state.delivery?.externalMessageId, "urn:li:share:accepted-123");
      const second = await send();
      assert.equal(second.status, 200);
      assert.deepEqual(await second.json(), { postId: "urn:li:share:accepted-123", duplicate: true });
      assert.equal(providerCalls, 1);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      if (previousVersion === undefined) delete process.env.LINKEDIN_API_VERSION;
      else process.env.LINKEDIN_API_VERSION = previousVersion;
    }
  });
});


describe("LinkedIn proactive quota enforcement", () => {
  it("blocks a member post before the LinkedIn API call and persists the quota retry deadline", async () => {
    const previousVersion = process.env.LINKEDIN_API_VERSION;
    const previousEncryptionKey = process.env.TOKEN_ENCRYPTION_KEY;
    const previousKeyId = process.env.TOKEN_ENCRYPTION_KEY_ID;
    process.env.TOKEN_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
    process.env.TOKEN_ENCRYPTION_KEY_ID = "test-key";
    process.env.LINKEDIN_API_VERSION = "202612";
    const accessTokenCipher = Buffer.from(JSON.stringify(encryptSecret("linkedin-access-token", Buffer.alloc(32, 7), "test-key")));
    const state: { delivery: { id: string; status: string; externalMessageId: string | null; errorCode: string | null; retryAfterAt: Date | null } | null } = { delivery: null };
    let providerCalls = 0;
    let gateArgs: unknown[] = [];
    const prisma = {
      channelAccount: {
        findFirst: async () => ({ id: "account-a", tenantId: "tenant-a", agentId: "agent-a", externalAccountId: "linkedin-member-123", credential: { accessTokenCipher, expiresAt: null } }),
      },
      outboundDelivery: {
        findUnique: async () => state.delivery,
        create: async () => { state.delivery = { id: "delivery-a", status: "PROCESSING", externalMessageId: null, errorCode: null, retryAfterAt: null }; return state.delivery; },
        updateMany: async ({ where, data }: { where: { status?: string }; data: Record<string, unknown> }) => {
          if (where.status && state.delivery?.status !== where.status) return { count: 0 };
          if (state.delivery) Object.assign(state.delivery, data);
          return { count: state.delivery ? 1 : 0 };
        },
      },
    } as unknown as PrismaClient;
    const auth: RequestHandler = (request, _response, next) => { Object.assign(request, { auth: authContext }); next(); };
    const app = express();
    app.use(express.json());
    app.use(createLinkedInRouter(
      prisma,
      auth,
      async () => { providerCalls += 1; return new Response(null, { status: 201, headers: { "x-restli-id": "urn:li:share:unexpected" } }); },
      async (...args) => { gateArgs = args; throw new ProviderRateLimitError("LinkedIn", "25", "Configured quota exceeded"); },
    ));
    const server: Server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const response = await fetch("http://127.0.0.1:" + address.port + "/agents/agent-a/channels/account-a/linkedin/posts", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "A single LinkedIn post", idempotencyKey: "linkedin-key-0001" }),
      });
      assert.equal(response.status, 429);
      assert.equal(response.headers.get("retry-after"), "25");
      assert.deepEqual(gateArgs.slice(0, 2), ["linkedin", "posts.member.create"]);
      assert.equal(gateArgs[3], "linkedin-member-123");
      assert.equal(providerCalls, 0);
      assert.equal(state.delivery?.status, "FAILED");
      assert.equal(state.delivery?.errorCode, "PROVIDER_RATE_LIMITED");
      assert.ok(state.delivery?.retryAfterAt instanceof Date);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      if (previousVersion === undefined) delete process.env.LINKEDIN_API_VERSION; else process.env.LINKEDIN_API_VERSION = previousVersion;
      if (previousEncryptionKey === undefined) delete process.env.TOKEN_ENCRYPTION_KEY; else process.env.TOKEN_ENCRYPTION_KEY = previousEncryptionKey;
      if (previousKeyId === undefined) delete process.env.TOKEN_ENCRYPTION_KEY_ID; else process.env.TOKEN_ENCRYPTION_KEY_ID = previousKeyId;
    }
  });
});

describe("LinkedIn publishing rate-limit retry windows", () => {
  it("persists Retry-After and blocks the same idempotency key until its deadline", async () => {
    const previousVersion = process.env.LINKEDIN_API_VERSION;
    const previousEncryptionKey = process.env.TOKEN_ENCRYPTION_KEY;
    const previousKeyId = process.env.TOKEN_ENCRYPTION_KEY_ID;
    process.env.TOKEN_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
    process.env.TOKEN_ENCRYPTION_KEY_ID = "test-key";
    process.env.LINKEDIN_API_VERSION = "202612";
    const encrypted = encryptSecret("linkedin-access-token", Buffer.alloc(32, 7), "test-key");
    const accessTokenCipher = Buffer.from(JSON.stringify(encrypted));
    const state: { delivery: { id: string; status: string; externalMessageId: string | null; errorCode: string | null; retryAfterAt: Date | null } | null } = { delivery: null };
    let providerCalls = 0;
    const prisma = {
      channelAccount: {
        findFirst: async () => ({
          id: "account-a", tenantId: "tenant-a", agentId: "agent-a",
          externalAccountId: "linkedin-member-123", credential: { accessTokenCipher, expiresAt: null },
        }),
      },
      outboundDelivery: {
        findUnique: async () => state.delivery,
        create: async () => {
          state.delivery = { id: "delivery-a", status: "PROCESSING", externalMessageId: null, errorCode: null, retryAfterAt: null };
          return state.delivery;
        },
        updateMany: async ({ where, data }: { where: { status?: string }; data: Record<string, unknown> }) => {
          if (where.status && state.delivery?.status !== where.status) return { count: 0 };
          if (state.delivery) Object.assign(state.delivery, data);
          return { count: state.delivery ? 1 : 0 };
        },
      },
    } as unknown as PrismaClient;
    const auth: RequestHandler = (request, _response, next) => {
      Object.assign(request, { auth: authContext });
      next();
    };
    const app = express();
    app.use(express.json());
    app.use(createLinkedInRouter(prisma, auth, async () => {
      providerCalls += 1;
      return new Response(JSON.stringify({ message: "Resource level throttle limit reached" }), {
        status: 429, headers: { "Retry-After": "25" },
      });
    }));
    const server: Server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const url = "http://127.0.0.1:" + address.port + "/agents/agent-a/channels/account-a/linkedin/posts";
      const send = () => fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "Rate limited LinkedIn post", idempotencyKey: "linkedin-rate-key-01" }),
      });
      const first = await send();
      assert.equal(first.status, 429);
      assert.equal(first.headers.get("retry-after"), "25");
      assert.equal(state.delivery?.status, "FAILED");
      assert.equal(state.delivery?.errorCode, "PROVIDER_RATE_LIMITED");
      assert.ok(state.delivery?.retryAfterAt instanceof Date);
      const second = await send();
      assert.equal(second.status, 429);
      assert.ok(Number(second.headers.get("retry-after")) >= 1);
      assert.equal(providerCalls, 1);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      if (previousVersion === undefined) delete process.env.LINKEDIN_API_VERSION;
      else process.env.LINKEDIN_API_VERSION = previousVersion;
      if (previousEncryptionKey === undefined) delete process.env.TOKEN_ENCRYPTION_KEY;
      else process.env.TOKEN_ENCRYPTION_KEY = previousEncryptionKey;
      if (previousKeyId === undefined) delete process.env.TOKEN_ENCRYPTION_KEY_ID;
      else process.env.TOKEN_ENCRYPTION_KEY_ID = previousKeyId;
    }
  });
});


describe("LinkedIn organization publishing rate-limit retry windows", () => {
  it("persists Retry-After and blocks a repeated organization post before calling LinkedIn again", async () => {
    const previousVersion = process.env.LINKEDIN_API_VERSION;
    const previousEncryptionKey = process.env.TOKEN_ENCRYPTION_KEY;
    const previousKeyId = process.env.TOKEN_ENCRYPTION_KEY_ID;
    process.env.TOKEN_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
    process.env.TOKEN_ENCRYPTION_KEY_ID = "test-key";
    process.env.LINKEDIN_API_VERSION = "202612";
    const encrypted = encryptSecret("linkedin-access-token", Buffer.alloc(32, 7), "test-key");
    const accessTokenCipher = Buffer.from(JSON.stringify(encrypted));
    const state: { delivery: { id: string; status: string; externalMessageId: string | null; errorCode: string | null; retryAfterAt: Date | null } | null } = { delivery: null };
    let providerCalls = 0;
    const prisma = {
      channelAccount: {
        findFirst: async () => ({
          id: "account-a", tenantId: "tenant-a", agentId: "agent-a", provider: "LINKEDIN",
          credential: { scopes: ["w_organization_social"], expiresAt: null, accessTokenCipher },
        }),
      },
      outboundDelivery: {
        findUnique: async () => state.delivery,
        create: async () => {
          state.delivery = { id: "delivery-org", status: "PROCESSING", externalMessageId: null, errorCode: null, retryAfterAt: null };
          return state.delivery;
        },
        updateMany: async ({ where, data }: { where: { status?: string }; data: Record<string, unknown> }) => {
          if (where.status && state.delivery?.status !== where.status) return { count: 0 };
          if (state.delivery) Object.assign(state.delivery, data);
          return { count: state.delivery ? 1 : 0 };
        },
      },
    } as unknown as PrismaClient;
    const auth: RequestHandler = (request, _response, next) => {
      Object.assign(request, { auth: authContext });
      next();
    };
    const app = express();
    app.use(express.json());
    app.use(createLinkedInRouter(prisma, auth, async () => {
      providerCalls += 1;
      return new Response(JSON.stringify({ message: "Resource level throttle limit reached" }), {
        status: 429, headers: { "Retry-After": "31" },
      });
    }));
    const server: Server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const url = "http://127.0.0.1:" + address.port + "/agents/agent-a/channels/account-a/linkedin/organizations/123/posts";
      const send = () => fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "Organization update", idempotencyKey: "linkedin-org-rate-key-01" }),
      });
      const first = await send();
      assert.equal(first.status, 429);
      assert.equal(first.headers.get("retry-after"), "31");
      assert.equal(state.delivery?.status, "FAILED");
      assert.equal(state.delivery?.errorCode, "PROVIDER_RATE_LIMITED");
      assert.ok(state.delivery?.retryAfterAt instanceof Date);
      const second = await send();
      assert.equal(second.status, 429);
      assert.ok(Number(second.headers.get("retry-after")) >= 1);
      assert.equal(providerCalls, 1);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      if (previousVersion === undefined) delete process.env.LINKEDIN_API_VERSION;
      else process.env.LINKEDIN_API_VERSION = previousVersion;
      if (previousEncryptionKey === undefined) delete process.env.TOKEN_ENCRYPTION_KEY;
      else process.env.TOKEN_ENCRYPTION_KEY = previousEncryptionKey;
      if (previousKeyId === undefined) delete process.env.TOKEN_ENCRYPTION_KEY_ID;
      else process.env.TOKEN_ENCRYPTION_KEY_ID = previousKeyId;
    }
  });
});
