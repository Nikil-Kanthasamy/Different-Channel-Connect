import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import express, { type RequestHandler } from "express";
import { createServer, type Server } from "node:http";
import type { PrismaClient } from "@prisma/client";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { createInstagramMediaRouter, downloadInstagramAttachment, INSTAGRAM_MAX_MEDIA_BYTES, purgeExpiredInstagramMedia, removeInstagramAttachment } from "../src/channels/instagram-media.js";

describe("Instagram attachment storage", () => {
  it("downloads allowlisted Meta CDN media into private opaque storage", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "instagram-media-"));
    try {
      const stored = await downloadInstagramAttachment({
        url: "https://scontent.cdninstagram.com/photo.jpg", type: "image",
      }, {
        directory,
        fetcher: async (url, init) => {
          assert.equal(String(url), "https://scontent.cdninstagram.com/photo.jpg");
          assert.equal(init?.redirect, "error");
          assert.ok(init?.signal, "Instagram media downloads must have a timeout");
          return new Response(Buffer.from("image-bytes"), {
            headers: { "content-type": "image/jpeg", "content-length": "11" },
          });
        },
      });
      assert.match(stored.storageKey, /^[0-9a-f-]{36}$/i);
      assert.equal(stored.mimeType, "image/jpeg");
      assert.equal(stored.byteSize, 11);
      assert.deepEqual(await readFile(path.join(directory, stored.storageKey)), Buffer.from("image-bytes"));
      await removeInstagramAttachment(stored.storageKey, directory);
      await assert.rejects(() => readFile(path.join(directory, stored.storageKey)));
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });


  it("purges expired Instagram blobs while preserving attachment metadata", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "instagram-media-retention-"));
    try {
      const storageKey = randomUUID();
      await writeFile(path.join(directory, storageKey), "expired-media", { mode: 0o600 });
      let query: Record<string, unknown> | undefined;
      let update: Record<string, unknown> | undefined;
      const prisma = {
        messageAttachment: {
          findMany: async (args: { where: Record<string, unknown>; take: number }) => {
            query = args.where;
            assert.equal(args.take, 10);
            return [{ id: "attachment-a", storageKey }];
          },
          updateMany: async (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
            update = args;
            return { count: 1 };
          },
        },
      } as unknown as import("@prisma/client").PrismaClient;
      const result = await purgeExpiredInstagramMedia(prisma, { retentionDays: 30, batchSize: 10, directory });
      assert.deepEqual(result, { examined: 1, deleted: 1, failed: 0 });
      assert.ok(query);
      assert.deepEqual(query.message, { conversation: { account: { provider: "INSTAGRAM" } } });
      assert.deepEqual(update, {
        where: { id: "attachment-a", storageKey },
        data: { storageKey: null },
      });
      await assert.rejects(() => readFile(path.join(directory, storageKey)));
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rejects invalid media retention settings instead of silently changing the retention window", async () => {
    const prisma = {
      messageAttachment: { findMany: async () => { throw new Error("query should not run"); } },
    } as unknown as PrismaClient;
    for (const retentionDays of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 3651]) {
      await assert.rejects(
        () => purgeExpiredInstagramMedia(prisma, { retentionDays }),
        /retention days must be a positive integer from 1 to 3650/,
      );
    }
  });

  it("fails closed on malformed environment retention values", async () => {
    const previous = process.env.INSTAGRAM_MEDIA_RETENTION_DAYS;
    process.env.INSTAGRAM_MEDIA_RETENTION_DAYS = "1e2";
    const prisma = {
      messageAttachment: { findMany: async () => { throw new Error("query should not run"); } },
    } as unknown as PrismaClient;
    try {
      await assert.rejects(
        () => purgeExpiredInstagramMedia(prisma),
        /retention days must be a positive integer from 1 to 3650/,
      );
    } finally {
      if (previous === undefined) delete process.env.INSTAGRAM_MEDIA_RETENTION_DAYS;
      else process.env.INSTAGRAM_MEDIA_RETENTION_DAYS = previous;
    }
  });

  it("keeps the database storage key when an expired media file cannot be removed", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "instagram-media-retention-missing-"));
    try {
      let updates = 0;
      const storageKey = randomUUID();
      await mkdir(path.join(directory, storageKey));
      const prisma = {
        messageAttachment: {
          findMany: async () => [{ id: "attachment-missing", storageKey }],
          updateMany: async () => { updates += 1; return { count: 1 }; },
        },
      } as unknown as import("@prisma/client").PrismaClient;
      const result = await purgeExpiredInstagramMedia(prisma, { retentionDays: 30, directory });
      assert.deepEqual(result, { examined: 1, deleted: 0, failed: 1 });
      assert.equal(updates, 0);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rejects arbitrary hosts, non-HTTPS URLs, and unsupported attachment types before fetching", async () => {
    let calls = 0;
    const fetcher = async () => { calls += 1; return new Response("x"); };
    await assert.rejects(() => downloadInstagramAttachment({ url: "https://example.com/a.jpg", type: "image" }, { fetcher }), /invalid media URL/);
    await assert.rejects(() => downloadInstagramAttachment({ url: "http://scontent.cdninstagram.com/a.jpg", type: "image" }, { fetcher }), /invalid media URL/);
    await assert.rejects(() => downloadInstagramAttachment({ url: "https://scontent.cdninstagram.com/a.jpg", type: "ephemeral" }, { fetcher }), /not downloadable/);
    assert.equal(calls, 0);
  });

  it("falls back to a safe content type for malformed stored MIME metadata", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "instagram-media-mime-"));
    const storageKey = randomUUID();
    await writeFile(path.join(directory, storageKey), "private");
    const prisma = {
      messageAttachment: {
        findFirst: async () => ({
          fileName: "private.txt\r\nX-Injected: yes",
          mimeType: "text/plain\r\nX-Injected: yes",
          storageKey,
        }),
      },
    } as unknown as import("@prisma/client").PrismaClient;
    const requireAuth: RequestHandler = (request, _response, next) => {
      request.auth = { tenantId: "tenant-a", userId: "user-a", sessionId: "session-a", email: "a@example.test" };
      next();
    };
    const app = express();
    app.use(createInstagramMediaRouter(prisma, requireAuth, directory));
    const server: Server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Test server did not bind to a TCP port");
    try {
      const response = await fetch(`http://127.0.0.1:${address.port}/attachments/instagram/attachment-a`);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("content-type"), "application/octet-stream");
      const disposition = response.headers.get("content-disposition") || "";
      assert.ok(!disposition.includes("\r") && !disposition.includes("\n"));
      assert.ok(!disposition.includes("X-Injected:"));
      assert.equal(await response.text(), "private");
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("cancels oversized media streams when the streamed body exceeds the limit", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "instagram-media-limit-"));
    let cancelled = false;
    try {
      await assert.rejects(() => downloadInstagramAttachment({
        url: "https://lookaside.fbsbx.com/large.bin", type: "file",
      }, {
        directory,
        fetcher: async () => new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(INSTAGRAM_MAX_MEDIA_BYTES));
            controller.enqueue(new Uint8Array(1));
          },
          cancel() { cancelled = true; },
        }), { headers: { "content-type": "application/octet-stream" } }),
      }), /20 MB limit/);
      assert.equal(cancelled, true, "oversized streamed downloads must be cancelled");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("cancels media bodies rejected by the declared content length", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "instagram-media-declared-limit-"));
    let cancelled = false;
    try {
      await assert.rejects(() => downloadInstagramAttachment({
        url: "https://lookaside.fbsbx.com/declared-large.bin", type: "file",
      }, {
        directory,
        fetcher: async () => new Response(new ReadableStream<Uint8Array>({
          start(controller) { controller.enqueue(new Uint8Array(1)); },
          cancel() { cancelled = true; },
        }), {
          headers: {
            "content-type": "application/octet-stream",
            "content-length": String(INSTAGRAM_MAX_MEDIA_BYTES + 1),
          },
        }),
      }), /20 MB limit/);
      assert.equal(cancelled, true, "preflight-rejected downloads must be cancelled");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
