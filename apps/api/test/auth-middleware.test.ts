import assert from "node:assert/strict";
import express from "express";
import type { AddressInfo } from "node:net";
import type { PrismaClient } from "@prisma/client";
import { afterEach, describe, it } from "node:test";
import { createSessionToken, sessionAuth } from "../src/security/auth.js";

const servers: ReturnType<express.Express["listen"]>[] = [];

async function start(prisma: Partial<PrismaClient>) {
  const app = express();
  app.get("/protected", sessionAuth(prisma as PrismaClient), (request, response) => {
    response.json({ userId: request.auth?.userId });
  });
  const server = app.listen(0);
  servers.push(server);
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const address = server.address() as AddressInfo;
  return (authorization: string) => fetch(`http://127.0.0.1:${address.port}/protected`, {
    headers: { authorization },
  });
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  })));
});

describe("session authentication middleware", () => {
  it("accepts issued base64url session tokens and case-insensitive bearer schemes", async () => {
    const issued = createSessionToken();
    let lookups = 0;
    const fetchRoute = await start({
      session: {
        findUnique: async ({ where }: { where: { tokenHash: string } }) => {
          lookups += 1;
          assert.equal(where.tokenHash, issued.tokenHash);
          return {
            id: "session-1",
            expiresAt: new Date(Date.now() + 60_000),
            user: { id: "user-1", tenantId: "tenant-1", email: "user@example.com" },
          };
        },
      },
    } as unknown as Partial<PrismaClient>);

    for (const scheme of ["Bearer", "bearer", "BEARER"]) {
      const response = await fetchRoute(`${scheme} ${issued.token}`);
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { userId: "user-1" });
    }
    assert.equal(lookups, 3);
  });

  it("rejects malformed tokens before querying the session store", async () => {
    let lookups = 0;
    const fetchRoute = await start({
      session: {
        findUnique: async () => {
          lookups += 1;
          return null;
        },
      },
    } as unknown as Partial<PrismaClient>);

    for (const header of [
      "",
      "Basic abc",
      "Bearer short",
      `Bearer ${"x".repeat(257)}`,
      `Bearer ${"x".repeat(43)} trailing`,
      `Bearer ${"x".repeat(42)}`,
    ]) {
      const response = await fetchRoute(header);
      assert.equal(response.status, 401);
    }
    assert.equal(lookups, 0);
  });
});
