import assert from "node:assert/strict";
import express, { type RequestHandler } from "express";
import { createServer, type Server } from "node:http";
import type { PrismaClient } from "@prisma/client";
import { describe, it } from "node:test";
import { createLinkedInRouter } from "../src/channels/linkedin-routes.js";
import { createUnipileRouter } from "../src/channels/unipile-routes.js";
import { createEmailOAuthRouter } from "../src/email/oauth-routes.js";

describe("public provider callback routing", () => {
  it("allows signed/tokenized provider callbacks before the bearer-auth gate while protecting connection initiation", async () => {
    const prisma = {} as PrismaClient;
    const unauthorized: RequestHandler = (_request, response) => {
      response.status(401).json({ error: "Authentication required" });
    };
    const app = express();
    app.use(express.json());
    app.use(createUnipileRouter(prisma, unauthorized, async () => new Response("unexpected", { status: 500 })));
    app.use(createLinkedInRouter(prisma, unauthorized));
    app.use(createEmailOAuthRouter(prisma, unauthorized));
    // Mirrors the API-wide bearer-auth middleware that follows the public callback routers.
    app.use(unauthorized);

    const server: Server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const base = `http://127.0.0.1:${address.port}`;

      const googleCallback = await fetch(base + "/oauth/google/callback");
      assert.equal(googleCallback.status, 400, "Google callback reaches OAuth state validation without bearer auth");

      const linkedInCallback = await fetch(base + "/oauth/linkedin/callback", { redirect: "manual" });
      assert.equal(linkedInCallback.status, 303, "LinkedIn callback reaches its safe incomplete-callback redirect");
      assert.match(new URL(linkedInCallback.headers.get("location") ?? "http://localhost/").searchParams.get("error") ?? "", /LinkedIn authorization callback was incomplete/);

      const unipileCallback = await fetch(base + "/channels/unipile/callback/one-time-token", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      assert.equal(unipileCallback.status, 400, "Unipile callback reaches its callback-token payload validation");

      const starts = await Promise.all([
        fetch(base + "/agents/agent-a/providers/gmail/connect", { method: "POST" }),
        fetch(base + "/agents/agent-a/providers/outlook/connect", { method: "POST" }),
        fetch(base + "/agents/agent-a/providers/linkedin/connect", { method: "POST" }),
      ]);
      assert.deepEqual(starts.map((response) => response.status), [401, 401, 401]);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});
