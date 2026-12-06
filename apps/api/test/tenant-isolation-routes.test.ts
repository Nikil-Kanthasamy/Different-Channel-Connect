import assert from "node:assert/strict";
import { once } from "node:events";
import express, { type RequestHandler } from "express";
import type { PrismaClient } from "@prisma/client";
import { describe, it } from "node:test";
import { createEmailInboxRouter } from "../src/email/inbox-routes.js";
import { createMessagingRouter } from "../src/channels/messaging-routes.js";
import { createSenderRuleRouter } from "../src/channels/sender-rule-routes.js";
import { createEmailOAuthRouter } from "../src/email/oauth-routes.js";
import { createUnipileRouter } from "../src/channels/unipile-routes.js";
import { createLinkedInRouter } from "../src/channels/linkedin-routes.js";

const authContext = {
  userId: "user-owned",
  tenantId: "tenant-owned",
  sessionId: "session-owned",
  email: "owner@example.test",
};

async function exerciseScopedRoute(
  routerFactory: (prisma: PrismaClient, auth: RequestHandler) => express.Router,
  path: string,
  method = "GET",
  body?: string,
) {
  let capturedWhere: Record<string, unknown> | undefined;
  const prisma = {
    channelAccount: {
      findFirst: async (args: { where: Record<string, unknown> }) => {
        capturedWhere = args.where;
        // Simulate that the requested account belongs to a different tenant.
        return null;
      },
    },
  } as unknown as PrismaClient;

  const app = express();
  const auth: RequestHandler = (request, _response, next) => {
    Object.assign(request, { auth: authContext });
    next();
  };
  app.use(express.json());
  app.use(routerFactory(prisma, auth));
  const server = app.listen(0);
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const response = await fetch("http://127.0.0.1:" + address.port + path, {
      method,
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body,
    });
    assert.equal(response.status, 404);
    assert.equal(capturedWhere?.id, "account-from-another-tenant");
    assert.equal(capturedWhere?.agentId, "agent-from-another-tenant");
    assert.equal(capturedWhere?.tenantId, authContext.tenantId);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

describe("cross-account email inbox isolation", () => {
  it("limits the aggregated mailbox query to connected email accounts in the authenticated tenant and agent", async () => {
    let capturedWhere: Record<string, unknown> | undefined;
    const prisma = {
      channelAccount: {
        findMany: async (args: { where: Record<string, unknown> }) => {
          capturedWhere = args.where;
          return [];
        },
      },
      conversation: { findMany: async () => [] },
    } as unknown as PrismaClient;
    const app = express();
    const auth: RequestHandler = (request, _response, next) => {
      Object.assign(request, { auth: authContext });
      next();
    };
    app.use(createEmailInboxRouter(prisma, auth));
    const server = app.listen(0);
    await once(server, "listening");
    try {
      const address = server.address();
      assert.ok(address && typeof address === "object");
      const response = await fetch("http://127.0.0.1:" + address.port + "/agents/agent-owned/inbox/threads");
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { items: [] });
      assert.equal(capturedWhere?.tenantId, authContext.tenantId);
      assert.equal(capturedWhere?.agentId, "agent-owned");
      assert.equal(capturedWhere?.status, "CONNECTED");
      assert.deepEqual(capturedWhere?.provider, { in: ["GMAIL", "OUTLOOK", "IMAP_SMTP"] });
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("rejects malformed opaque pagination cursors", async () => {
    const prisma = { channelAccount: { findMany: async () => { throw new Error("should not query"); } } } as unknown as PrismaClient;
    const app = express();
    const auth: RequestHandler = (request, _response, next) => {
      Object.assign(request, { auth: authContext });
      next();
    };
    app.use(createEmailInboxRouter(prisma, auth));
    const server = app.listen(0);
    await once(server, "listening");
    try {
      const address = server.address();
      assert.ok(address && typeof address === "object");
      for (const cursor of ["not-a-cursor", "a".repeat(1025)]) {
        const response = await fetch("http://127.0.0.1:" + address.port + "/agents/agent-owned/inbox/threads?cursor=" + encodeURIComponent(cursor));
        assert.equal(response.status, 400);
      }
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});

describe("tenant isolation on connected-account routes", () => {
  it("scopes email inbox account lookups to the authenticated tenant and requested agent", async () => {
    await exerciseScopedRoute(
      createEmailInboxRouter,
      "/agents/agent-from-another-tenant/email/accounts/account-from-another-tenant/folders",
    );
  });

  it("scopes messaging account lookups to the authenticated tenant and requested agent", async () => {
    await exerciseScopedRoute(
      createMessagingRouter,
      "/agents/agent-from-another-tenant/channels/account-from-another-tenant/conversations",
    );
  });

  it("scopes sender-rule account lookups to the authenticated tenant and requested agent", async () => {
    await exerciseScopedRoute(
      createSenderRuleRouter,
      "/agents/agent-from-another-tenant/accounts/account-from-another-tenant/sender-rules",
    );
  });

  it("scopes LinkedIn member publishing account lookups to the authenticated tenant and requested agent", async () => {
    await exerciseScopedRoute(
      createLinkedInRouter,
      "/agents/agent-from-another-tenant/channels/account-from-another-tenant/linkedin/posts",
      "POST",
      JSON.stringify({ text: "tenant isolation check" }),
    );
  });
});


async function exerciseAgentScopedConnectRoute(
  routerFactory: (prisma: PrismaClient, auth: RequestHandler) => express.Router,
  path: string,
) {
  let capturedWhere: Record<string, unknown> | undefined;
  const prisma = {
    agent: {
      findFirst: async (args: { where: Record<string, unknown> }) => {
        capturedWhere = args.where;
        return null;
      },
    },
  } as unknown as PrismaClient;
  const app = express();
  const auth: RequestHandler = (request, _response, next) => {
    Object.assign(request, { auth: authContext });
    next();
  };
  app.use(routerFactory(prisma, auth));
  const server = app.listen(0);
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const response = await fetch("http://127.0.0.1:" + address.port + path, { method: "POST" });
    assert.equal(response.status, 404);
    assert.equal(capturedWhere?.id, "agent-from-another-tenant");
    assert.equal(capturedWhere?.tenantId, authContext.tenantId);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

describe("tenant isolation on provider connection routes", () => {
  it("prevents OAuth connection attempts for agents outside the authenticated tenant", async () => {
    await exerciseAgentScopedConnectRoute(
      createEmailOAuthRouter,
      "/agents/agent-from-another-tenant/providers/gmail/connect",
    );
  });

  it("prevents Unipile connection attempts for agents outside the authenticated tenant", async () => {
    await exerciseAgentScopedConnectRoute(
      createUnipileRouter,
      "/agents/agent-from-another-tenant/providers/whatsapp/connect",
    );
  });

  it("prevents LinkedIn OAuth connection attempts for agents outside the authenticated tenant", async () => {
    await exerciseAgentScopedConnectRoute(
      createLinkedInRouter,
      "/agents/agent-from-another-tenant/providers/linkedin/connect",
    );
  });
});
