import assert from "node:assert/strict";
import express, { type RequestHandler } from "express";
import { createServer, type Server } from "node:http";
import type { PrismaClient } from "@prisma/client";
import { afterEach, describe, it } from "node:test";
import { createWhatsAppUploadRouter } from "../src/channels/whatsapp-upload-routes.js";

describe("WhatsApp workspace upload route", () => {
  it("scopes upload account lookup to the authenticated tenant and agent", async () => {
    let lookup: Record<string, unknown> | undefined;
    const prisma = {
      channelAccount: {
        findFirst: async ({ where }: { where: Record<string, unknown> }) => {
          lookup = where;
          return null;
        },
      },
    } as unknown as PrismaClient;
    const requireAuth: RequestHandler = (request, _response, next) => {
      request.auth = {
        tenantId: "tenant-1", userId: "user-1", sessionId: "session-1", email: "test@example.test",
      };
      next();
    };
    const app = express();
    app.use(createWhatsAppUploadRouter(prisma, requireAuth, async () => {
      throw new Error("Meta must not be called for an account outside the tenant");
    }));
    const server: Server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Test server did not bind to a TCP port");
    try {
      const response = await fetch(
        `http://127.0.0.1:${address.port}/agents/agent-1/channels/account-1/media`,
        { method: "POST", headers: { "content-type": "application/octet-stream", "x-media-type": "image/jpeg" }, body: Buffer.from("image") },
      );
      assert.equal(response.status, 404);
      assert.deepEqual(lookup, {
        id: "account-1", agentId: "agent-1", tenantId: "tenant-1", provider: "WHATSAPP", status: "CONNECTED",
      });
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});
