import assert from "node:assert/strict";
import { once } from "node:events";
import express, { type RequestHandler } from "express";
import type { PrismaClient } from "@prisma/client";
import { describe, it } from "node:test";
import { createNativeImapRouter, nativeImapConnectionErrorResponse } from "../src/email/native-imap-routes.js";
import { ProviderAccountCapacityError } from "../src/channels/capacity.js";

async function postConnect(body: unknown, agentExists = true, dependencies?: Parameters<typeof createNativeImapRouter>[2], prismaOverride?: PrismaClient) {
  const prisma = prismaOverride ?? ({
    agent: {
      findFirst: async () => agentExists ? { id: "agent-1" } : null,
    },
  } as unknown as PrismaClient);
  const auth: RequestHandler = (request, _response, next) => {
    Object.assign(request, {
      auth: { userId: "user-1", tenantId: "tenant-1", sessionId: "session-1", email: "owner@example.test" },
    });
    next();
  };
  const app = express();
  app.use(express.json());
  app.use(createNativeImapRouter(prisma, auth, dependencies));
  const server = app.listen(0);
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address === "object");
    return await fetch("http://127.0.0.1:" + address.port + "/agents/agent-1/providers/imap_smtp/connect-native", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

const validShape = {
  emailAddress: "owner@example.test",
  imap: { host: "imap.example.test", port: 993, secure: true, username: "owner", password: "secret" },
  smtp: { host: "smtp.example.test", port: 587, secure: false, username: "owner", password: "secret" },
};

describe("native IMAP/SMTP client-safe errors", () => {
  it("does not expose provider diagnostics or credentials", () => {
    const result = nativeImapConnectionErrorResponse(
      new Error("AUTHENTICATIONFAILED password=private-secret provider trace"),
    );
    assert.equal(result.status, 400);
    assert.equal(
      result.error,
      "Could not verify the IMAP/SMTP connection. Check server, port, TLS and credentials.",
    );
    assert.equal(result.error.includes("private-secret"), false);
    assert.equal(result.error.includes("provider trace"), false);
  });

  it("preserves the conflict status for capacity errors without echoing internals", () => {
    const result = nativeImapConnectionErrorResponse(new ProviderAccountCapacityError());
    assert.equal(result.status, 409);
    assert.equal(result.error, "Mailbox account capacity reached.");
    assert.equal(result.error.includes("tenant"), false);
  });

  it("does not classify unrelated provider errors as capacity conflicts based on message text", () => {
    const result = nativeImapConnectionErrorResponse(new Error("provider capacity probe failed"));
    assert.equal(result.status, 400);
    assert.equal(
      result.error,
      "Could not verify the IMAP/SMTP connection. Check server, port, TLS and credentials.",
    );
  });
});

describe("native IMAP/SMTP connection route validation", () => {
  it("rejects unsupported mail ports and TLS combinations before attempting connections", async () => {
    const response = await postConnect({
      ...validShape,
      imap: { ...validShape.imap, port: 143, secure: true },
    });
    assert.equal(response.status, 400);
  });

  it("rejects malformed mailbox addresses and missing credentials", async () => {
    const response = await postConnect({
      ...validShape,
      emailAddress: "not-an-email",
      smtp: { ...validShape.smtp, password: "" },
    });
    assert.equal(response.status, 400);
  });

  it("requires the agent to belong to the authenticated tenant", async () => {
    const response = await postConnect(validShape, false);
    assert.equal(response.status, 404);
  });


  it("acquires the disconnect-compatible provider lock before checking capacity", async () => {
    const previousKey = process.env.TOKEN_ENCRYPTION_KEY;
    const previousKeyId = process.env.TOKEN_ENCRYPTION_KEY_ID;
    process.env.TOKEN_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
    process.env.TOKEN_ENCRYPTION_KEY_ID = "native-test";
    const order: string[] = [];
    let lockKey: string | undefined;
    const account = { id: "account-1", emailAddress: "owner@example.test", status: "CONNECTED" };
    const prisma = {
      agent: { findFirst: async () => ({ id: "agent-1" }) },
      channelAccount: { findUnique: async () => null },
      $transaction: async (callback: (tx: unknown) => Promise<unknown>) => callback({
        $queryRawUnsafe: async (_query: string, key: string) => {
          order.push("lock");
          lockKey = key;
          return [];
        },
        channelAccount: {
          count: async () => { order.push("capacity-count"); return 0; },
          create: async () => account,
        },
        encryptedCredential: { upsert: async () => ({}) },
        auditLog: { create: async () => ({}) },
      }),
    } as unknown as PrismaClient;
    const dependencies = {
      resolvePublicMailHost: async (host: string) => ({ address: host === "imap.example.test" ? "203.0.113.10" : "203.0.113.11", family: 4 as const }),
      verifyImap: async () => undefined,
      verifySmtp: async () => undefined,
    };
    try {
      const response = await postConnect(validShape, true, dependencies, prisma);
      assert.equal(response.status, 201);
      assert.equal(lockKey, "tenant-1:agent-1:imap_smtp");
      assert.deepEqual(order, ["lock", "capacity-count"]);
    } finally {
      if (previousKey === undefined) delete process.env.TOKEN_ENCRYPTION_KEY;
      else process.env.TOKEN_ENCRYPTION_KEY = previousKey;
      if (previousKeyId === undefined) delete process.env.TOKEN_ENCRYPTION_KEY_ID;
      else process.env.TOKEN_ENCRYPTION_KEY_ID = previousKeyId;
    }
  });

  it("requires a valid encryption key before attempting outbound connections", async () => {
    const previous = process.env.TOKEN_ENCRYPTION_KEY;
    delete process.env.TOKEN_ENCRYPTION_KEY;
    try {
      const response = await postConnect(validShape, true);
      assert.equal(response.status, 503);
    } finally {
      if (previous === undefined) delete process.env.TOKEN_ENCRYPTION_KEY;
      else process.env.TOKEN_ENCRYPTION_KEY = previous;
    }
  });
});
