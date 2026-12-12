import assert from "node:assert/strict";
import express, { type RequestHandler } from "express";
import type { PrismaClient } from "@prisma/client";
import { createServer, type Server } from "node:http";
import { describe, it } from "node:test";
import { createAccountManagementRouter } from "../src/account-routes.js";

const authContext = {
  userId: "user-a", tenantId: "tenant-a", sessionId: "session-a", email: "a@example.test",
};
const auth: RequestHandler = (request, _response, next) => {
  Object.assign(request, { auth: authContext });
  next();
};

describe("account disconnect route", () => {
  it("marks only the tenant-owned account disconnected, deletes credentials, and audits the change", async () => {
    const events: string[] = [];
    let updateWhere: Record<string, unknown> | undefined;
    let credentialWhere: Record<string, unknown> | undefined;
    let audit: Record<string, unknown> | undefined;
    const prisma = {
      channelAccount: {
        findFirst: async (args: { where: Record<string, unknown> }) => {
          assert.deepEqual(args.where, { id: "account-a", agentId: "agent-a", tenantId: "tenant-a" });
          return { id: "account-a", provider: "GMAIL", status: "CONNECTED" };
        },
      },
      $transaction: async (callback: (tx: unknown) => Promise<unknown>) => callback({
        $queryRawUnsafe: async (_query: string, lockKey: string) => {
          assert.equal(lockKey, "tenant-a:agent-a:gmail");
          events.push("lock");
          return [];
        },
        channelAccount: {
          updateMany: async (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
            updateWhere = args.where;
            assert.deepEqual(args.data, { status: "DISCONNECTED" });
            events.push("status");
            return { count: 1 };
          },
        },
        encryptedCredential: {
          deleteMany: async (args: { where: Record<string, unknown> }) => {
            credentialWhere = args.where;
            events.push("credentials");
            return { count: 1 };
          },
        },
        providerEvent: {
          updateMany: async (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
            assert.deepEqual(args.where, { channelAccountId: "account-a", processedAt: null });
            assert.equal(args.data.processingError, "Account disconnected before event processing");
            assert.ok(args.data.processedAt instanceof Date);
            events.push("receipts");
            return { count: 2 };
          },
        },
        auditLog: {
          create: async (args: { data: Record<string, unknown> }) => {
            audit = args.data;
            events.push("audit");
            return {};
          },
        },
      }),
    } as unknown as PrismaClient;
    const app = express();
    app.use(createAccountManagementRouter(prisma, auth));
    const server: Server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const response = await fetch(`http://127.0.0.1:${address.port}/agents/agent-a/accounts/account-a`, {
        method: "DELETE",
      });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), {
        accountId: "account-a",
        status: "DISCONNECTED",
        credentialsDeleted: true,
        providerGrantRevocationRequired: true,
        changed: true,
      });
      assert.deepEqual(updateWhere, {
        id: "account-a", agentId: "agent-a", tenantId: "tenant-a", status: { not: "DISCONNECTED" },
      });
      assert.deepEqual(credentialWhere, { channelAccountId: "account-a" });
      assert.deepEqual(events, ["lock", "status", "credentials", "receipts", "audit"]);
      assert.equal(audit?.tenantId, "tenant-a");
      assert.equal(audit?.agentId, "agent-a");
      assert.equal(audit?.action, "channel_account.disconnected");
      assert.equal(audit?.resourceId, "account-a");
      assert.deepEqual(audit?.metadata, {
        provider: "GMAIL", credentialsDeleted: true, providerGrantRevocationRequired: true,
      });
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("does not touch another tenant's account", async () => {
    let transactionCalled = false;
    const prisma = {
      channelAccount: { findFirst: async () => null },
      $transaction: async () => { transactionCalled = true; },
    } as unknown as PrismaClient;
    const app = express();
    app.use(createAccountManagementRouter(prisma, auth));
    const server: Server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const response = await fetch(`http://127.0.0.1:${address.port}/agents/agent-a/accounts/foreign-account`, {
        method: "DELETE",
      });
      assert.equal(response.status, 404);
      assert.equal(transactionCalled, false);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});
