import assert from "node:assert/strict";
import type { PrismaClient } from "@prisma/client";
import { describe, it } from "node:test";
import { deleteExpiredConnectionAttempts, deleteExpiredSessions } from "../src/security/session-cleanup-worker.js";

describe("expired session cleanup", () => {
  it("deletes expired sessions in bounded batches without touching active sessions", async () => {
    const now = new Date("2026-12-07T12:00:00.000Z");
    const expired = Array.from({ length: 5 }, (_, index) => ({ id: `expired-${index}` }));
    const selected: number[] = [];
    const deleted: string[][] = [];
    const prisma = {
      session: {
        findMany: async (args: {
          where: { expiresAt: { lte: Date } };
          select: { id: true };
          orderBy: { expiresAt: "asc" };
          take: number;
        }) => {
          assert.equal(args.where.expiresAt.lte, now);
          assert.deepEqual(args.select, { id: true });
          assert.deepEqual(args.orderBy, { expiresAt: "asc" });
          selected.push(args.take);
          const batch = expired.splice(0, args.take);
          return batch;
        },
        deleteMany: async (args: {
          where: { id: { in: string[] }; expiresAt: { lte: Date } };
        }) => {
          assert.equal(args.where.expiresAt.lte, now);
          deleted.push(args.where.id.in);
          return { count: args.where.id.in.length };
        },
      },
    } as unknown as PrismaClient;

    const result = await deleteExpiredSessions(prisma, { batchSize: 2, now: () => now });
    assert.deepEqual(result, { deleted: 5, batches: 3 });
    assert.deepEqual(selected, [2, 2, 2]);
    assert.deepEqual(deleted, [["expired-0", "expired-1"], ["expired-2", "expired-3"], ["expired-4"]]);
  });

  it("rejects invalid batch sizes", async () => {
    const prisma = { session: {} } as unknown as PrismaClient;
    await assert.rejects(() => deleteExpiredSessions(prisma, { batchSize: 0 }), /batchSize/);
    await assert.rejects(() => deleteExpiredSessions(prisma, { batchSize: 5_001 }), /batchSize/);
  });
  it("removes expired OAuth and Hosted Auth attempts in bounded batches", async () => {
    const now = new Date("2026-12-07T12:00:00.000Z");
    const oauthRows = ["oauth-1", "oauth-2", "oauth-3"].map((id) => ({ id }));
    const unipileRows = ["unipile-1"].map((id) => ({ id }));
    const deletedOAuth: string[][] = [];
    const deletedUnipile: string[][] = [];
    const makeDelegate = (rows: Array<{ id: string }>, deleted: string[][]) => ({
      findMany: async (args: { where: { expiresAt: { lte: Date } }; take: number }) => {
        assert.equal(args.where.expiresAt.lte, now);
        return rows.splice(0, args.take);
      },
      deleteMany: async (args: { where: { id: { in: string[] }; expiresAt: { lte: Date } } }) => {
        assert.equal(args.where.expiresAt.lte, now);
        deleted.push(args.where.id.in);
        return { count: args.where.id.in.length };
      },
    });
    const prisma = {
      oAuthAttempt: makeDelegate(oauthRows, deletedOAuth),
      unipileConnectionAttempt: makeDelegate(unipileRows, deletedUnipile),
    } as unknown as PrismaClient;

    const result = await deleteExpiredConnectionAttempts(prisma, { batchSize: 2, now: () => now });
    assert.deepEqual(result, { deleted: 4, batches: 3 });
    assert.deepEqual(deletedOAuth, [["oauth-1", "oauth-2"], ["oauth-3"]]);
    assert.deepEqual(deletedUnipile, [["unipile-1"]]);
  });

});
