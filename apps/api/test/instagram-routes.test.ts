import assert from "node:assert/strict";
import express, { type RequestHandler } from "express";
import type { PrismaClient } from "@prisma/client";
import { createServer, type Server } from "node:http";
import { afterEach, describe, it } from "node:test";
import { decryptSecret, encryptSecret } from "../src/security/token-crypto.js";
import { createInstagramRouter } from "../src/channels/instagram-routes.js";
import { ProviderRateLimitError } from "../src/email/http-response.js";
import { ProviderQuotaUnavailableError } from "../src/security/provider-quota.js";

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

describe("Instagram message reaction route", () => {
  it("validates tenant-owned inbound messages and audits the reaction", async () => {
    process.env.TOKEN_ENCRYPTION_KEY = key.toString("base64");
    process.env.TOKEN_ENCRYPTION_KEY_ID = "test-key";
    const cipher = Buffer.from(JSON.stringify(encryptSecret("instagram-access-token", key, "test-key")));
    let accountWhere: Record<string, unknown> | undefined;
    let conversationWhere: Record<string, unknown> | undefined;
    let messageWhere: Record<string, unknown> | undefined;
    let audit: Record<string, unknown> | undefined;
    const prisma = {
      channelAccount: {
        findFirst: async (args: { where: Record<string, unknown> }) => {
          accountWhere = args.where;
          return { id: "account-a", externalAccountId: "17841400000000001", agentId: "agent-a" };
        },
      },
      conversation: {
        findFirst: async (args: { where: Record<string, unknown> }) => {
          conversationWhere = args.where;
          return { id: "conversation-a" };
        },
      },
      message: {
        findFirst: async (args: { where: Record<string, unknown> }) => {
          messageWhere = args.where;
          return { id: "message-a", externalMessageId: "igmid.customer-message", senderExternalId: "1234567890123" };
        },
      },
      encryptedCredential: {
        findUnique: async () => ({ accessTokenCipher: cipher }),
      },
      auditLog: {
        create: async (args: { data: Record<string, unknown> }) => { audit = args.data; return {}; },
      },
    } as unknown as PrismaClient;
    const auth: RequestHandler = (request, _response, next) => {
      Object.assign(request, { auth: authContext });
      next();
    };
    const app = express();
    app.use(express.json());
    app.use(createInstagramRouter(prisma, auth, async (url, init) => {
      assert.equal(String(url), "https://graph.instagram.com/v23.0/17841400000000001/messages");
      assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer instagram-access-token");
      assert.deepEqual(JSON.parse(String(init?.body)), {
        recipient: { id: "1234567890123" }, sender_action: "react",
        payload: { message_id: "igmid.customer-message", reaction: "❤️" },
      });
      return new Response(JSON.stringify({ recipient_id: "1234567890123" }));
    }));
    process.env.INSTAGRAM_GRAPH_API_VERSION = "v23.0";
    const server: Server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const response = await fetch(
        `http://127.0.0.1:${address.port}/agents/agent-a/providers/instagram/account-a/conversations/conversation-a/messages/message-a/reaction`,
        { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "react", emoji: "❤️" }) },
      );
      assert.equal(response.status, 200);
      assert.deepEqual(accountWhere, {
        id: "account-a", agentId: "agent-a", tenantId: "tenant-a", provider: "INSTAGRAM", status: "CONNECTED",
      });
      assert.deepEqual(conversationWhere, { externalThreadId: "conversation-a", channelAccountId: "account-a" });
      assert.deepEqual(messageWhere, {
        externalMessageId: "message-a", conversationId: "conversation-a", direction: "INBOUND", senderExternalId: { not: null },
      });
      assert.equal(audit?.action, "instagram.message.reacted");
      assert.equal(audit?.resourceId, "message-a");
      assert.equal(audit?.tenantId, "tenant-a");
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      delete process.env.INSTAGRAM_GRAPH_API_VERSION;
    }
  });
});



describe("Instagram reaction quota enforcement", () => {
  it("denies a reaction before loading credentials or calling Meta", async () => {
    let credentialLookups = 0;
    let providerCalls = 0;
    let quotaArgs: unknown[] = [];
    const prisma = {
      channelAccount: {
        findFirst: async () => ({ id: "account-a", externalAccountId: "17841400000000001", agentId: "agent-a", tenantId: "tenant-a" }),
      },
      conversation: { findFirst: async () => ({ id: "conversation-a" }) },
      message: { findFirst: async () => ({ id: "message-a", externalMessageId: "igmid.customer-message", senderExternalId: "1234567890123" }) },
      encryptedCredential: { findUnique: async () => { credentialLookups += 1; return null; } },
    } as unknown as PrismaClient;
    const auth: RequestHandler = (request, _response, next) => { Object.assign(request, { auth: authContext }); next(); };
    const app = express();
    app.use(express.json());
    app.use(createInstagramRouter(
      prisma,
      auth,
      async () => { providerCalls += 1; return new Response("{}", { status: 200 }); },
      async (...args) => { quotaArgs = args; throw new ProviderRateLimitError("Instagram", "18", "Configured quota exceeded"); },
    ));
    const server: Server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const response = await fetch("http://127.0.0.1:" + address.port + "/agents/agent-a/providers/instagram/account-a/conversations/conversation-a/messages/message-a/reaction", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "react", emoji: "❤️" }),
      });
      assert.equal(response.status, 429);
      assert.equal(response.headers.get("retry-after"), "18");
      assert.deepEqual(quotaArgs.slice(0, 2), ["instagram", "messages.react"]);
      assert.equal(credentialLookups, 0);
      assert.equal(providerCalls, 0);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});

describe("Instagram connection verification quota enforcement", () => {
  it("denies profile verification before calling Meta", async () => {
    let providerCalls = 0;
    let quotaArgs: unknown[] = [];
    const prisma = {
      agent: { findFirst: async () => ({ id: "agent-a" }) },
    } as unknown as PrismaClient;
    const auth: RequestHandler = (request, _response, next) => {
      Object.assign(request, { auth: authContext });
      next();
    };
    const app = express();
    app.use(express.json());
    app.use(createInstagramRouter(
      prisma,
      auth,
      async () => { providerCalls += 1; return new Response("{}", { status: 200 }); },
      async (...args) => {
        quotaArgs = args;
        throw new ProviderRateLimitError("Instagram", "23", "Configured quota exceeded");
      },
    ));
    const server: Server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const response = await fetch("http://127.0.0.1:" + address.port + "/agents/agent-a/providers/instagram/connect", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ accessToken: "instagram-test-access-token-value" }),
      });
      assert.equal(response.status, 429);
      assert.equal(response.headers.get("retry-after"), "23");
      assert.deepEqual(quotaArgs.slice(0, 2), ["instagram", "profile.verify"]);
      assert.equal(providerCalls, 0);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});

describe("Instagram quota infrastructure failure", () => {
  it("fails closed with 503 before profile verification when quota evaluation is unavailable", async () => {
    let providerCalls = 0;
    const prisma = {
      agent: { findFirst: async () => ({ id: "agent-a" }) },
    } as unknown as PrismaClient;
    const auth: RequestHandler = (request, _response, next) => {
      Object.assign(request, { auth: authContext });
      next();
    };
    const app = express();
    app.use(express.json());
    app.use(createInstagramRouter(
      prisma,
      auth,
      async () => { providerCalls += 1; return new Response("{}", { status: 200 }); },
      async () => { throw new ProviderQuotaUnavailableError("instagram"); },
    ));
    const server: Server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const response = await fetch("http://127.0.0.1:" + address.port + "/agents/agent-a/providers/instagram/connect", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ accessToken: "instagram-test-access-token-value" }),
      });
      assert.equal(response.status, 503);
      assert.equal(providerCalls, 0);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});

describe("Instagram reconnect capacity serialization", () => {
  it("rechecks a disconnected account after acquiring the provider lock", async () => {
    process.env.TOKEN_ENCRYPTION_KEY = key.toString("base64");
    process.env.TOKEN_ENCRYPTION_KEY_ID = "test-key";
    process.env.INSTAGRAM_GRAPH_API_VERSION = "v23.0";
    const events: string[] = [];
    const savedAccount = { id: "account-a", displayName: "@support", status: "CONNECTED" };
    const tx = {
      $queryRawUnsafe: async (_query: string, lockKey: string) => {
        events.push("provider-lock");
        assert.equal(lockKey, "tenant-a:agent-a:instagram");
        return [];
      },
      channelAccount: {
        findUnique: async () => { events.push("account-status-read"); return { status: "DISCONNECTED" }; },
        count: async () => { events.push("capacity-count"); return 0; },
        update: async () => { events.push("account-update"); return savedAccount; },
      },
      encryptedCredential: { upsert: async () => { events.push("credential-upsert"); return {}; } },
      auditLog: { create: async () => { events.push("audit-create"); return {}; } },
    };
    const prisma = {
      agent: { findFirst: async () => ({ id: "agent-a" }) },
      channelAccount: {
        findUnique: async () => ({
          id: "account-a", tenantId: "tenant-a", agentId: "agent-a", status: "CONNECTED",
        }),
      },
      $transaction: async (callback: (transaction: typeof tx) => Promise<unknown>) => callback(tx),
    } as unknown as PrismaClient;
    const auth: RequestHandler = (request, _response, next) => {
      Object.assign(request, { auth: authContext });
      next();
    };
    const app = express();
    app.use(express.json());
    app.use(createInstagramRouter(prisma, auth, async (url) => {
      assert.equal(String(url), "https://graph.instagram.com/v23.0/me?fields=user_id%2Cusername");
      return new Response(JSON.stringify({ user_id: "17841400000000001", username: "support" }));
    }));
    const server: Server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const response = await fetch(`http://127.0.0.1:${address.port}/agents/agent-a/providers/instagram/connect`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ accessToken: "instagram-test-access-token-value" }),
      });
      assert.equal(response.status, 201);
      assert.ok(events.indexOf("provider-lock") < events.indexOf("account-status-read"));
      assert.ok(events.indexOf("account-status-read") < events.indexOf("capacity-count"));
      assert.ok(events.indexOf("capacity-count") < events.indexOf("account-update"));
      assert.ok(events.indexOf("account-update") < events.indexOf("credential-upsert"));
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      delete process.env.INSTAGRAM_GRAPH_API_VERSION;
    }
  });
});


describe("Instagram reaction audit persistence failure", () => {
  it("returns the accepted reaction result when audit logging fails after provider acceptance", async () => {
    process.env.TOKEN_ENCRYPTION_KEY = key.toString("base64");
    process.env.TOKEN_ENCRYPTION_KEY_ID = "test-key";
    process.env.INSTAGRAM_GRAPH_API_VERSION = "v23.0";
    const cipher = Buffer.from(JSON.stringify(encryptSecret("instagram-access-token", key, "test-key")));
    let providerCalls = 0;
    const prisma = {
      channelAccount: {
        findFirst: async () => ({ id: "account-a", externalAccountId: "17841400000000001", agentId: "agent-a" }),
      },
      conversation: { findFirst: async () => ({ id: "conversation-a" }) },
      message: {
        findFirst: async () => ({ id: "message-a", externalMessageId: "igmid.customer-message", senderExternalId: "1234567890123" }),
      },
      encryptedCredential: { findUnique: async () => ({ accessTokenCipher: cipher }) },
      auditLog: { create: async () => { throw new Error("simulated audit database failure"); } },
    } as unknown as PrismaClient;
    const auth: RequestHandler = (request, _response, next) => {
      Object.assign(request, { auth: authContext });
      next();
    };
    const app = express();
    app.use(express.json());
    app.use(createInstagramRouter(prisma, auth, async () => {
      providerCalls += 1;
      return new Response(JSON.stringify({ recipient_id: "1234567890123" }));
    }));
    const server: Server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const response = await fetch(
        `http://127.0.0.1:${address.port}/agents/agent-a/providers/instagram/account-a/conversations/conversation-a/messages/message-a/reaction`,
        { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "react", emoji: "❤️" }) },
      );
      assert.equal(response.status, 200);
      assert.ok(Number.isFinite(Date.parse((await response.json() as { acceptedAt: string }).acceptedAt)));
      assert.equal(providerCalls, 1);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      delete process.env.INSTAGRAM_GRAPH_API_VERSION;
    }
  });
});


describe("Instagram reaction provider rate limits", () => {
  it("returns HTTP 429 and Retry-After when Meta throttles a reaction", async () => {
    const previousVersion = process.env.INSTAGRAM_GRAPH_API_VERSION;
    process.env.TOKEN_ENCRYPTION_KEY = key.toString("base64");
    process.env.TOKEN_ENCRYPTION_KEY_ID = "test-key";
    process.env.INSTAGRAM_GRAPH_API_VERSION = "v23.0";
    const cipher = Buffer.from(JSON.stringify(encryptSecret("instagram-access-token", key, "test-key")));
    let auditCalls = 0;
    const prisma = {
      channelAccount: {
        findFirst: async () => ({ id: "account-a", externalAccountId: "17841400000000001", agentId: "agent-a" }),
      },
      conversation: { findFirst: async () => ({ id: "conversation-a" }) },
      message: {
        findFirst: async () => ({ id: "message-a", externalMessageId: "igmid.customer-message", senderExternalId: "1234567890123" }),
      },
      encryptedCredential: { findUnique: async () => ({ accessTokenCipher: cipher }) },
      auditLog: { create: async () => { auditCalls += 1; return {}; } },
    } as unknown as PrismaClient;
    const auth: RequestHandler = (request, _response, next) => {
      Object.assign(request, { auth: authContext });
      next();
    };
    const app = express();
    app.use(express.json());
    app.use(createInstagramRouter(prisma, auth, async () =>
      new Response(JSON.stringify({ error: { message: "User request limit reached" } }), {
        status: 429, headers: { "Retry-After": "45" },
      }),
    ));
    const server: Server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const response = await fetch(
        `http://127.0.0.1:${address.port}/agents/agent-a/providers/instagram/account-a/conversations/conversation-a/messages/message-a/reaction`,
        { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "react", emoji: "❤️" }) },
      );
      assert.equal(response.status, 429);
      assert.equal(response.headers.get("retry-after"), "45");
      assert.deepEqual(await response.json(), { error: "Instagram is rate limiting reactions. Please retry later." });
      assert.equal(auditCalls, 0);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      if (previousVersion === undefined) delete process.env.INSTAGRAM_GRAPH_API_VERSION;
      else process.env.INSTAGRAM_GRAPH_API_VERSION = previousVersion;
    }
  });
});


describe("Instagram token refresh rate limits", () => {
  it("returns HTTP 429 and Retry-After when Meta throttles token refresh", async () => {
    const cipher = Buffer.from(JSON.stringify(encryptSecret("instagram-access-token", key, "test-key")));
    process.env.TOKEN_ENCRYPTION_KEY = key.toString("base64");
    process.env.TOKEN_ENCRYPTION_KEY_ID = "test-key";
    const prisma = {
      channelAccount: { findFirst: async () => ({ id: "account-a", tenantId: "tenant-a", agentId: "agent-a" }) },
      encryptedCredential: { findUnique: async () => ({ accessTokenCipher: cipher }) },
    } as unknown as PrismaClient;
    const auth: RequestHandler = (request, _response, next) => {
      Object.assign(request, { auth: authContext });
      next();
    };
    const app = express();
    app.use(express.json());
    app.use(createInstagramRouter(prisma, auth, async () =>
      new Response(JSON.stringify({ error: { message: "User request limit reached" } }), {
        status: 429, headers: { "Retry-After": "37" },
      }),
    ));
    const server: Server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const response = await fetch(
        `http://127.0.0.1:${address.port}/agents/agent-a/providers/instagram/account-a/refresh`,
        { method: "POST" },
      );
      assert.equal(response.status, 429);
      assert.equal(response.headers.get("retry-after"), "37");
      assert.deepEqual(await response.json(), { error: "Instagram is rate limiting token refresh. Please retry later." });
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});


describe("Instagram connection verification rate limits", () => {
  it("returns HTTP 429 and Retry-After when Meta throttles token verification", async () => {
    const previousVersion = process.env.INSTAGRAM_GRAPH_API_VERSION;
    process.env.INSTAGRAM_GRAPH_API_VERSION = "v23.0";
    const prisma = {
      agent: { findFirst: async () => ({ id: "agent-a" }) },
    } as unknown as PrismaClient;
    const auth: RequestHandler = (request, _response, next) => {
      Object.assign(request, { auth: authContext });
      next();
    };
    const app = express();
    app.use(express.json());
    app.use(createInstagramRouter(prisma, auth, async () =>
      new Response(JSON.stringify({ error: { message: "User request limit reached" } }), {
        status: 429, headers: { "Retry-After": "29" },
      }),
    ));
    const server: Server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const response = await fetch(
        `http://127.0.0.1:${address.port}/agents/agent-a/providers/instagram/connect`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ accessToken: "a-valid-instagram-access-token" }),
        },
      );
      assert.equal(response.status, 429);
      assert.equal(response.headers.get("retry-after"), "29");
      assert.deepEqual(await response.json(), { error: "Instagram is rate limiting connection verification. Please retry later." });
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      if (previousVersion === undefined) delete process.env.INSTAGRAM_GRAPH_API_VERSION;
      else process.env.INSTAGRAM_GRAPH_API_VERSION = previousVersion;
    }
  });
});
