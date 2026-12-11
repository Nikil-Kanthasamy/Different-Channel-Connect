import assert from "node:assert/strict";
import express, { type RequestHandler } from "express";
import type { PrismaClient } from "@prisma/client";
import { createServer, type Server } from "node:http";
import { afterEach, describe, it } from "node:test";
import { createEmailOAuthRouter } from "../src/email/oauth-routes.js";

const originalMaximum = process.env.MAX_ACCOUNTS_PER_PROVIDER_PER_AGENT;

afterEach(() => {
  if (originalMaximum === undefined) delete process.env.MAX_ACCOUNTS_PER_PROVIDER_PER_AGENT;
  else process.env.MAX_ACCOUNTS_PER_PROVIDER_PER_AGENT = originalMaximum;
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
});
