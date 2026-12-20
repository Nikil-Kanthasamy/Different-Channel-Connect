import assert from "node:assert/strict";
import express, { type RequestHandler } from "express";
import type { PrismaClient } from "@prisma/client";
import { createServer, type Server } from "node:http";
import { afterEach, describe, it } from "node:test";
import { createUnipileRouter } from "../src/channels/unipile-routes.js";
import { ProviderRateLimitError } from "../src/email/http-response.js";

const originalDsn = process.env.UNIPILE_DSN;
const originalToken = process.env.UNIPILE_ACCESS_TOKEN;
const originalApiBase = process.env.API_BASE_URL;
const originalAppBase = process.env.APP_BASE_URL;

afterEach(() => {
  if (originalDsn === undefined) delete process.env.UNIPILE_DSN;
  else process.env.UNIPILE_DSN = originalDsn;
  if (originalToken === undefined) delete process.env.UNIPILE_ACCESS_TOKEN;
  else process.env.UNIPILE_ACCESS_TOKEN = originalToken;
  if (originalApiBase === undefined) delete process.env.API_BASE_URL;
  else process.env.API_BASE_URL = originalApiBase;
  if (originalAppBase === undefined) delete process.env.APP_BASE_URL;
  else process.env.APP_BASE_URL = originalAppBase;
});

const auth: RequestHandler = (request, _response, next) => {
  request.auth = { tenantId: "tenant-a", userId: "user-a", sessionId: "session-a", email: "a@example.test" };
  next();
};

async function listen(app: express.Express): Promise<{ server: Server; url: string }> {
  const server: Server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Test server did not bind");
  return { server, url: `http://127.0.0.1:${address.port}` };
}

describe("Unipile connection quota gates", () => {
  it("denies hosted authentication setup before creating an attempt or calling Unipile", async () => {
    process.env.UNIPILE_DSN = "api.unipile.com";
    process.env.UNIPILE_ACCESS_TOKEN = "test-unipile-key";
    process.env.API_BASE_URL = "https://api.example.test";
    process.env.APP_BASE_URL = "https://app.example.test";
    let attemptsCreated = 0;
    let providerCalls = 0;
    let quotaArgs: unknown[] = [];
    const prisma = {
      agent: { findFirst: async () => ({ id: "agent-a" }) },
      channelAccount: { count: async () => 0 },
      unipileConnectionAttempt: { create: async () => { attemptsCreated += 1; return { id: "attempt-a" }; } },
    } as unknown as PrismaClient;
    const app = express();
    app.use(express.json());
    app.use(createUnipileRouter(
      prisma,
      auth,
      async () => { providerCalls += 1; return new Response("{}", { status: 200 }); },
      async (...args) => {
        quotaArgs = args;
        throw new ProviderRateLimitError("Unipile", "29", "Configured quota exceeded");
      },
    ));
    const { server, url } = await listen(app);
    try {
      const response = await fetch(url + "/agents/agent-a/providers/instagram/connect", { method: "POST" });
      assert.equal(response.status, 429);
      assert.equal(response.headers.get("retry-after"), "29");
      assert.deepEqual(quotaArgs.slice(0, 2), ["unipile", "hosted.link"]);
      assert.equal(attemptsCreated, 0);
      assert.equal(providerCalls, 0);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("denies callback account lookup before calling Unipile", async () => {
    process.env.UNIPILE_DSN = "api.unipile.com";
    process.env.UNIPILE_ACCESS_TOKEN = "test-unipile-key";
    let providerCalls = 0;
    let quotaArgs: unknown[] = [];
    const prisma = {
      unipileConnectionAttempt: {
        findFirst: async () => ({
          id: "attempt-a", tenantId: "tenant-a", agentId: "agent-a", provider: "INSTAGRAM",
        }),
      },
    } as unknown as PrismaClient;
    const app = express();
    app.use(express.json());
    app.use(createUnipileRouter(
      prisma,
      auth,
      async () => { providerCalls += 1; return new Response("{}", { status: 200 }); },
      async (...args) => {
        quotaArgs = args;
        throw new ProviderRateLimitError("Unipile", "37", "Configured quota exceeded");
      },
    ));
    const { server, url } = await listen(app);
    try {
      const response = await fetch(url + "/channels/unipile/callback/callback-token", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "attempt-a", account_id: "unipile-account-a", status: "running" }),
      });
      assert.equal(response.status, 429);
      assert.equal(response.headers.get("retry-after"), "37");
      assert.deepEqual(quotaArgs.slice(0, 2), ["unipile", "accounts.get"]);
      assert.equal(providerCalls, 0);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});

describe("Unipile connection route rate limits", () => {
  it("returns HTTP 429 and Retry-After when hosted authentication is throttled", async () => {
    process.env.UNIPILE_DSN = "api.unipile.com";
    process.env.UNIPILE_ACCESS_TOKEN = "test-unipile-key";
    process.env.API_BASE_URL = "https://api.example.test";
    process.env.APP_BASE_URL = "https://app.example.test";
    const prisma = {
      agent: { findFirst: async () => ({ id: "agent-a" }) },
      channelAccount: { count: async () => 0 },
      unipileConnectionAttempt: { create: async () => ({ id: "attempt-a" }) },
    } as unknown as PrismaClient;
    const app = express();
    app.use(express.json());
    app.use(createUnipileRouter(prisma, auth, async () =>
      new Response(JSON.stringify({ message: "Too many requests" }), {
        status: 429, headers: { "Retry-After": "52" },
      }),
    ));
    const { server, url } = await listen(app);
    try {
      const response = await fetch(url + "/agents/agent-a/providers/instagram/connect", { method: "POST" });
      assert.equal(response.status, 429);
      assert.equal(response.headers.get("retry-after"), "52");
      assert.deepEqual(await response.json(), {
        error: "Unipile is rate limiting authentication setup. Please retry later.",
      });
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("returns HTTP 429 and Retry-After when callback account verification is throttled", async () => {
    process.env.UNIPILE_DSN = "api.unipile.com";
    process.env.UNIPILE_ACCESS_TOKEN = "test-unipile-key";
    const prisma = {
      unipileConnectionAttempt: {
        findFirst: async () => ({
          id: "attempt-a", tenantId: "tenant-a", agentId: "agent-a", provider: "INSTAGRAM",
        }),
      },
    } as unknown as PrismaClient;
    const app = express();
    app.use(express.json());
    app.use(createUnipileRouter(prisma, auth, async () =>
      new Response(JSON.stringify({ message: "Rate limit exceeded" }), {
        status: 429, headers: { "Retry-After": "67" },
      }),
    ));
    const { server, url } = await listen(app);
    try {
      const response = await fetch(url + "/channels/unipile/callback/callback-token", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "attempt-a", account_id: "unipile-account-a", status: "running" }),
      });
      assert.equal(response.status, 429);
      assert.equal(response.headers.get("retry-after"), "67");
      assert.deepEqual(await response.json(), {
        error: "Unipile is rate limiting account verification. Please retry later.",
      });
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});
