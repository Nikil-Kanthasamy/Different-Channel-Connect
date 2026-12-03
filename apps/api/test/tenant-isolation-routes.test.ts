import assert from "node:assert/strict";
import { once } from "node:events";
import express, { type RequestHandler } from "express";
import type { PrismaClient } from "@prisma/client";
import { describe, it } from "node:test";
import { createEmailInboxRouter } from "../src/email/inbox-routes.js";
import { createMessagingRouter } from "../src/channels/messaging-routes.js";
import { createSenderRuleRouter } from "../src/channels/sender-rule-routes.js";

const authContext = {
  userId: "user-owned",
  tenantId: "tenant-owned",
  sessionId: "session-owned",
  email: "owner@example.test",
};

async function exerciseScopedRoute(
  routerFactory: (prisma: PrismaClient, auth: RequestHandler) => express.Router,
  path: string,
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
  app.use(routerFactory(prisma, auth));
  const server = app.listen(0);
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const response = await fetch("http://127.0.0.1:" + address.port + path);
    assert.equal(response.status, 404);
    assert.equal(capturedWhere?.id, "account-from-another-tenant");
    assert.equal(capturedWhere?.agentId, "agent-from-another-tenant");
    assert.equal(capturedWhere?.tenantId, authContext.tenantId);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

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
});
