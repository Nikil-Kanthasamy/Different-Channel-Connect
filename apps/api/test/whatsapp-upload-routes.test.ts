import assert from "node:assert/strict";
import express, { type RequestHandler } from "express";
import { createServer, type Server } from "node:http";
import type { PrismaClient } from "@prisma/client";
import { describe, it } from "node:test";
import { createWhatsAppUploadRouter } from "../src/channels/whatsapp-upload-routes.js";
import { encryptSecret } from "../src/security/token-crypto.js";
import { ProviderRateLimitError } from "../src/email/http-response.js";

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
  it("enforces the configured WhatsApp media-upload quota before loading credentials", async () => {
    let credentialLookups = 0;
    let providerFetches = 0;
    let gateCall: unknown[] = [];
    const prisma = {
      channelAccount: {
        findFirst: async () => ({ id: "account-1", externalAccountId: "phone-number-1", tenantId: "tenant-1" }),
      },
      encryptedCredential: { findUnique: async () => { credentialLookups += 1; return null; } },
    } as unknown as PrismaClient;
    const requireAuth: RequestHandler = (request, _response, next) => {
      request.auth = { tenantId: "tenant-1", userId: "user-1", sessionId: "session-1", email: "test@example.test" };
      next();
    };
    const app = express();
    app.use(createWhatsAppUploadRouter(
      prisma,
      requireAuth,
      async () => { providerFetches += 1; return new Response("{}", { status: 200 }); },
      async (...args) => { gateCall = args; throw new ProviderRateLimitError("WhatsApp", "12", "Configured quota exceeded"); },
    ));
    const server: Server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const response = await fetch("http://127.0.0.1:" + address.port + "/agents/agent-1/channels/account-1/media", {
        method: "POST", headers: { "content-type": "application/octet-stream", "x-media-type": "image/jpeg" }, body: Buffer.from("image-bytes"),
      });
      assert.equal(response.status, 429);
      assert.equal(response.headers.get("retry-after"), "12");
      assert.deepEqual(gateCall.slice(0, 2), ["whatsapp", "media.upload"]);
      assert.equal(credentialLookups, 0);
      assert.equal(providerFetches, 0);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("rejects uploads above the 20 MiB route limit before account lookup", async () => {
    let accountLookups = 0;
    const prisma = {
      channelAccount: {
        findFirst: async () => { accountLookups += 1; return null; },
      },
    } as unknown as PrismaClient;
    const requireAuth: RequestHandler = (request, _response, next) => {
      request.auth = {
        tenantId: "tenant-1", userId: "user-1", sessionId: "session-1", email: "test@example.test",
      };
      next();
    };
    const app = express();
    app.use(createWhatsAppUploadRouter(prisma, requireAuth));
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
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Test server did not bind to a TCP port");
    try {
      const response = await fetch(
        `http://127.0.0.1:${address.port}/agents/agent-1/channels/account-1/media`,
        {
          method: "POST",
          headers: { "content-type": "application/octet-stream", "x-media-type": "image/jpeg" },
          body: Buffer.alloc(20 * 1024 * 1024 + 1),
        },
      );
      assert.equal(response.status, 413);
      assert.deepEqual(await response.json(), { error: "Request body is too large" });
      assert.equal(accountLookups, 0);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });


  it("forwards Meta's Retry-After header when a media upload is rate limited", async () => {
    const previousKey = process.env.TOKEN_ENCRYPTION_KEY;
    const previousKeyId = process.env.TOKEN_ENCRYPTION_KEY_ID;
    const previousVersion = process.env.WHATSAPP_GRAPH_API_VERSION;
    process.env.TOKEN_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString("base64");
    process.env.TOKEN_ENCRYPTION_KEY_ID = "test-key";
    process.env.WHATSAPP_GRAPH_API_VERSION = "v23.0";
    const encrypted = encryptSecret("whatsapp-access-token", Buffer.alloc(32, 9), "test-key");
    const accessTokenCipher = Buffer.from(JSON.stringify(encrypted));
    const prisma = {
      channelAccount: {
        findFirst: async () => ({ id: "account-1", externalAccountId: "phone-number-1" }),
      },
      encryptedCredential: {
        findUnique: async () => ({ accessTokenCipher }),
      },
    } as unknown as PrismaClient;
    const requireAuth: RequestHandler = (request, _response, next) => {
      request.auth = { tenantId: "tenant-1", userId: "user-1", sessionId: "session-1", email: "test@example.test" };
      next();
    };
    const app = express();
    app.use(createWhatsAppUploadRouter(prisma, requireAuth, async () =>
      new Response(JSON.stringify({ error: { message: "Rate limit" } }), { status: 429, headers: { "Retry-After": "42" } }),
    ));
    const server: Server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const response = await fetch(`http://127.0.0.1:${address.port}/agents/agent-1/channels/account-1/media`, {
        method: "POST",
        headers: { "content-type": "application/octet-stream", "x-media-type": "image/jpeg", "x-file-name": "photo.jpg" },
        body: Buffer.from("image-bytes"),
      });
      assert.equal(response.status, 429);
      assert.equal(response.headers.get("retry-after"), "42");
      assert.deepEqual(await response.json(), { error: "WhatsApp is rate limiting media uploads. Please retry later." });
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      if (previousKey === undefined) delete process.env.TOKEN_ENCRYPTION_KEY;
      else process.env.TOKEN_ENCRYPTION_KEY = previousKey;
      if (previousKeyId === undefined) delete process.env.TOKEN_ENCRYPTION_KEY_ID;
      else process.env.TOKEN_ENCRYPTION_KEY_ID = previousKeyId;
      if (previousVersion === undefined) delete process.env.WHATSAPP_GRAPH_API_VERSION;
      else process.env.WHATSAPP_GRAPH_API_VERSION = previousVersion;
    }
  });

});
