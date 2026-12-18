import assert from "node:assert/strict";
import type { PrismaClient } from "@prisma/client";
import { afterEach, describe, it } from "node:test";
import { decryptSecret, encryptSecret } from "../src/security/token-crypto.js";
import { getInstagramTokenRefreshBatchOffset, refreshDueInstagramTokens } from "../src/channels/instagram-token-refresh-worker.js";

const originalKey = process.env.TOKEN_ENCRYPTION_KEY;
const originalKeyId = process.env.TOKEN_ENCRYPTION_KEY_ID;
const key = Buffer.alloc(32, 9);

afterEach(() => {
  if (originalKey === undefined) delete process.env.TOKEN_ENCRYPTION_KEY;
  else process.env.TOKEN_ENCRYPTION_KEY = originalKey;
  if (originalKeyId === undefined) delete process.env.TOKEN_ENCRYPTION_KEY_ID;
  else process.env.TOKEN_ENCRYPTION_KEY_ID = originalKeyId;
});

describe("Instagram automatic token refresh worker", () => {
  it("rotates batches across the full due-account set instead of starving accounts after repeated failures", () => {
    const sixHours = 6 * 60 * 60 * 1000;
    assert.deepEqual(
      [0, 1, 2, 3, 4, 5].map((window) => getInstagramTokenRefreshBatchOffset(new Date(window * sixHours), 250)),
      [0, 100, 200, 50, 150, 0],
    );
    assert.equal(getInstagramTokenRefreshBatchOffset(new Date(0), 100), 0);
    assert.equal(getInstagramTokenRefreshBatchOffset(new Date(0), 0), 0);
  });
  it("refreshes expiring connected accounts, encrypts the replacement, and audits the tenant", async () => {
    process.env.TOKEN_ENCRYPTION_KEY = key.toString("base64");
    process.env.TOKEN_ENCRYPTION_KEY_ID = "worker-test-key";
    const now = new Date("2026-12-01T00:00:00.000Z");
    const expiresAt = new Date("2026-12-10T00:00:00.000Z");
    const cipher = Buffer.from(JSON.stringify(encryptSecret("old-instagram-long-lived-token", key, "worker-test-key")));
    let update: Record<string, unknown> | undefined;
    let audit: Record<string, unknown> | undefined;
    const prismaData = {
      encryptedCredential: {
        count: async () => 1,
        findMany: async (args: { where: Record<string, unknown>; take: number; skip: number; orderBy: Record<string, unknown> }) => {
          assert.equal(args.take, 100);
          assert.equal(args.skip, 0);
          assert.deepEqual(args.orderBy, { channelAccountId: "asc" });
          assert.deepEqual(args.where, {
            channelAccountId: { in: ["account-1"] },
            expiresAt: { gt: now, lte: new Date(now.getTime() + 14 * 24 * 60 * 60 * 1000) },
          });
          return [{ channelAccountId: "account-1", accessTokenCipher: cipher }];
        },
        findUnique: async () => ({ accessTokenCipher: cipher, expiresAt }),
        updateMany: async (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
          assert.equal(args.where.channelAccountId, "account-1");
          update = args.data;
          return { count: 1 };
        },
      },
      channelAccount: { findMany: async (args: { where: Record<string, unknown> }) => {
        assert.deepEqual(args.where, { provider: "INSTAGRAM", status: "CONNECTED" });
        return [{ id: "account-1", tenantId: "tenant-1", agentId: "agent-1" }];
      } },
      auditLog: { create: async (args: { data: Record<string, unknown> }) => { audit = args.data; return {}; } },
    };
    const prisma = {
      ...prismaData,
      $transaction: async (work: (tx: typeof prismaData) => Promise<unknown>) => work(prismaData),
    } as unknown as PrismaClient;
    const result = await refreshDueInstagramTokens(prisma, {
      now: () => now,
      fetcher: async (url, init) => {
        assert.ok(init?.signal, "provider request must be cancellable by lease loss");
        const parsed = new URL(String(url));
        assert.equal(parsed.hostname, "graph.instagram.com");
        assert.equal(parsed.pathname, "/refresh_access_token");
        assert.equal(parsed.searchParams.get("grant_type"), "ig_refresh_token");
        assert.equal(init?.method, "GET");
        assert.equal(parsed.searchParams.get("access_token"), "old-instagram-long-lived-token");
        return new Response(JSON.stringify({
          access_token: "replacement-instagram-long-lived-token",
          token_type: "bearer",
          expires_in: 5_000_000,
        }));
      },
    });
    assert.deepEqual(result, { examined: 1, refreshed: 1, failed: 0 });
    assert.ok(update);
    const saved = JSON.parse(Buffer.from(update.accessTokenCipher as Uint8Array).toString("utf8"));
    assert.equal(decryptSecret(saved, key), "replacement-instagram-long-lived-token");
    assert.equal(update.encryptionKeyId, "worker-test-key");
    assert.ok(update.expiresAt instanceof Date);
    assert.equal(audit?.tenantId, "tenant-1");
    assert.equal(audit?.agentId, "agent-1");
    assert.equal(audit?.resourceId, "account-1");
    assert.deepEqual(audit?.metadata, {
      provider: "instagram",
      source: "automatic",
      expiresAt: (update.expiresAt as Date).toISOString(),
    });
  });

  it("does not commit a refreshed credential when its audit write fails", async () => {
    process.env.TOKEN_ENCRYPTION_KEY = key.toString("base64");
    const now = new Date("2026-12-01T00:00:00.000Z");
    const expiresAt = new Date("2026-12-10T00:00:00.000Z");
    const cipher = Buffer.from(JSON.stringify(encryptSecret("token-audit-atomicity", key, "local-v1")));
    let committed = false;
    const transaction = {
      encryptedCredential: { updateMany: async () => ({ count: 1 }) },
      auditLog: { create: async () => { throw new Error("audit database unavailable"); } },
    };
    const prisma = {
      channelAccount: { findMany: async () => [{ id: "account-audit", tenantId: "tenant-1", agentId: "agent-1" }] },
      encryptedCredential: {
        count: async () => 1,
        findMany: async () => [{ channelAccountId: "account-audit", accessTokenCipher: cipher }],
        findUnique: async () => ({ accessTokenCipher: cipher, expiresAt }),
      },
      $transaction: async (work: (tx: typeof transaction) => Promise<unknown>) => {
        const result = await work(transaction);
        committed = true;
        return result;
      },
    } as unknown as PrismaClient;
    const result = await refreshDueInstagramTokens(prisma, {
      now: () => now,
      fetcher: async () => new Response(JSON.stringify({
        access_token: "replacement-token-for-audit-atomicity",
        token_type: "bearer",
        expires_in: 5_000_000,
      })),
    });
    assert.deepEqual(result, { examined: 1, refreshed: 0, failed: 1 });
    assert.equal(committed, false);
  });

  it("does not overwrite credentials if another refresh changed the stored token first", async () => {
    process.env.TOKEN_ENCRYPTION_KEY = key.toString("base64");
    const now = new Date("2026-12-01T00:00:00.000Z");
    const expiresAt = new Date("2026-12-10T00:00:00.000Z");
    const cipher = Buffer.from(JSON.stringify(encryptSecret("old-token-for-race", key, "local-v1")));
    let auditWrites = 0;
    const prismaData = {
      encryptedCredential: {
        count: async () => 1,
        findMany: async () => [{ channelAccountId: "account-race", accessTokenCipher: cipher }],
        findUnique: async () => ({ accessTokenCipher: cipher, expiresAt }),
        updateMany: async () => ({ count: 0 }),
      },
      channelAccount: { findMany: async () => [{ id: "account-race", tenantId: "tenant-1", agentId: "agent-1" }] },
      auditLog: { create: async () => { auditWrites++; return {}; } },
    };
    const prisma = {
      ...prismaData,
      $transaction: async (work: (tx: typeof prismaData) => Promise<unknown>) => work(prismaData),
    } as unknown as PrismaClient;
    const result = await refreshDueInstagramTokens(prisma, {
      now: () => now,
      fetcher: async () => new Response(JSON.stringify({
        access_token: "replacement-token-for-race",
        token_type: "bearer",
        expires_in: 5_000_000,
      })),
    });
    assert.deepEqual(result, { examined: 1, refreshed: 0, failed: 0 });
    assert.equal(auditWrites, 0);
  });
});
