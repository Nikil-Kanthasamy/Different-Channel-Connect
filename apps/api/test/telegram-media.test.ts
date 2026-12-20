import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import express, { type RequestHandler } from "express";
import { createServer, type Server } from "node:http";
import type { PrismaClient } from "@prisma/client";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  createTelegramMediaRouter, downloadTelegramAttachment, extractTelegramFile, removeTelegramAttachment, TELEGRAM_MAX_FILE_BYTES,
} from "../src/channels/telegram-media.js";

describe("Telegram media handling", () => {
  it("extracts the largest photo variant and document metadata", () => {
    const photo = extractTelegramFile({
      photo: [
        { file_id: "small", file_unique_id: "small-u", file_size: 100 },
        { file_id: "large", file_unique_id: "large-u", file_size: 500 },
      ],
    });
    assert.equal(photo?.fileId, "large");
    assert.equal(photo?.fileName, "image.jpg");

    const document = extractTelegramFile({
      document: {
        file_id: "doc-id", file_unique_id: "doc-unique", file_name: "report.pdf",
        mime_type: "application/pdf", file_size: 1200,
      },
    });
    assert.equal(document?.fileName, "report.pdf");
    assert.equal(document?.mimeType, "application/pdf");
    assert.equal(document?.byteSize, 1200);
  });

  it("downloads a Telegram file into the configured local directory", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "telegram-media-"));
    try {
      let calls = 0;
      const requests: RequestInit[] = [];
      const result = await downloadTelegramAttachment("123456:token", {
        fileId: "file-id", fileUniqueId: "unique-id", fileName: "document.pdf",
        mimeType: "application/pdf", byteSize: 5,
      }, {
        directory,
        fetcher: async (input, init) => {
          calls += 1;
          requests.push(init ?? {});
          if (String(input).endsWith("/getFile")) {
            return new Response(JSON.stringify({ ok: true, result: { file_path: "documents/file.pdf", file_size: 5 } }));
          }
          return new Response(new Uint8Array([1, 2, 3, 4, 5]));
        },
      });
      assert.equal(calls, 2);
      assert.ok(requests.every((request) => request.redirect === "error"));
      assert.ok(requests.every((request) => request.signal instanceof AbortSignal));
      assert.equal(result.byteSize, 5);
      assert.equal((await readFile(path.join(directory, result.storageKey))).byteLength, 5);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("writes Telegram downloads through an injected shared storage adapter", async () => {
    const writes: Array<{ key: string; bytes: Buffer; contentType: string }> = [];
    const storage = {
      put: async (key: string, bytes: Uint8Array, contentType: string) => {
        writes.push({ key, bytes: Buffer.from(bytes), contentType });
      },
      get: async () => Buffer.alloc(0),
      delete: async () => undefined,
    };
    const result = await downloadTelegramAttachment("123456:token", {
      fileId: "file-id", fileName: "photo.jpg", mimeType: "image/jpeg", byteSize: 3,
    }, {
      storage,
      fetcher: async (input) => String(input).endsWith("/getFile")
        ? new Response(JSON.stringify({ ok: true, result: { file_path: "photos/photo.jpg", file_size: 3 } }))
        : new Response(new Uint8Array([1, 2, 3])),
    });
    assert.equal(writes.length, 1);
    assert.equal(writes[0]?.key, result.storageKey);
    assert.equal(writes[0]?.contentType, "image/jpeg");
    assert.deepEqual(writes[0]?.bytes, Buffer.from([1, 2, 3]));
  });

  it("cancels a Telegram media response rejected by declared content length", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "telegram-preflight-bound-"));
    let cancelled = false;
    const oversized = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array([1])); },
      cancel() { cancelled = true; },
    });
    try {
      await assert.rejects(() => downloadTelegramAttachment("token", { fileId: "file-1", fileName: "large.bin" }, {
        directory,
        fetcher: async (input) => String(input).endsWith("/getFile")
          ? new Response(JSON.stringify({ ok: true, result: { file_path: "large/file.bin" } }))
          : new Response(oversized, { headers: { "content-length": String(TELEGRAM_MAX_FILE_BYTES + 1) } }),
      }), /exceeds the supported 20 MB limit/);
      assert.equal(cancelled, true);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it("releases the Telegram media reader lock when a streamed read fails", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "telegram-reader-release-"));
    const failedBody = new ReadableStream<Uint8Array>({
      start(controller) { controller.error(new Error("stream failure")); },
    });
    try {
      await assert.rejects(() => downloadTelegramAttachment("token", { fileId: "file-1", fileName: "file.bin" }, {
        directory,
        fetcher: async (input) => String(input).endsWith("/getFile")
          ? new Response(JSON.stringify({ ok: true, result: { file_path: "file/file.bin" } }))
          : new Response(failedBody),
      }), /stream failure/);
      assert.equal(failedBody.locked, false);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it("rejects an empty media object instead of persisting a zero-byte attachment", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "telegram-empty-media-"));
    try {
      await assert.rejects(() => downloadTelegramAttachment("123456:token", {
        fileId: "empty-file", fileName: "empty.bin",
      }, {
        directory,
        fetcher: async (input) => String(input).endsWith("/getFile")
          ? new Response(JSON.stringify({ ok: true, result: { file_path: "empty/file.bin", file_size: 0 } }))
          : new Response(new Uint8Array()),
      }), /empty attachment/);
      assert.deepEqual(await readdir(directory), []);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rejects Telegram file paths that could alter the authenticated download URL", async () => {
    const unsafePaths = [
      "../secret", "folder/../secret", "folder\\\\secret", "folder/%2e%2e/secret",
      "folder/file.pdf?redirect=https://attacker.example", "folder/file.pdf#fragment",
      "/absolute/file.pdf", "folder//file.pdf",
    ];
    for (const file_path of unsafePaths) {
      const requested: string[] = [];
      await assert.rejects(() => downloadTelegramAttachment("123456:token", {
        fileId: "file-id", fileName: "document.pdf",
      }, {
        fetcher: async (input) => {
          requested.push(String(input));
          return new Response(JSON.stringify({ ok: true, result: { file_path } }));
        },
      }), /invalid attachment path/);
      assert.equal(requested.length, 1, "unsafe file path must be rejected before the download request");
    }
  });

  it("rejects files larger than Telegram's supported download limit", async () => {
    await assert.rejects(() => downloadTelegramAttachment("token", {
      fileId: "file-id", fileUniqueId: "unique-id", fileName: "large.bin",
      byteSize: TELEGRAM_MAX_FILE_BYTES + 1,
    }), /exceeds the configured size limit/);
  });

  it("ignores message types without a supported file attachment", () => {
    assert.equal(extractTelegramFile({ text: "hello" }), undefined);
  });
});

describe("Telegram media cleanup", () => {
  it("removes an uncommitted media file using its opaque storage key", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "telegram-media-cleanup-"));
    const key = "123e4567-e89b-12d3-a456-426614174000";
    try {
      await writeFile(path.join(directory, key), "orphan");
      await removeTelegramAttachment(key, directory);
      await assert.rejects(() => readFile(path.join(directory, key)), { code: "ENOENT" });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("falls back to a safe content type for malformed stored MIME metadata", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "telegram-media-mime-"));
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
    } as unknown as PrismaClient;
    const requireAuth: RequestHandler = (request, _response, next) => {
      request.auth = { tenantId: "tenant-a", userId: "user-a", sessionId: "session-a", email: "a@example.test" };
      next();
    };
    const app = express();
    app.use(createTelegramMediaRouter(prisma, requireAuth, directory));
    const server: Server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Test server did not bind to a TCP port");
    try {
      const response = await fetch(`http://127.0.0.1:${address.port}/attachments/telegram/attachment-a`);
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

  it("does not remove files with non-UUID storage keys", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "telegram-media-safe-"));
    try {
      await writeFile(path.join(directory, "keep.txt"), "keep");
      await removeTelegramAttachment("../keep.txt", directory);
      assert.equal((await readFile(path.join(directory, "keep.txt"), "utf8")), "keep");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("cancels oversized getFile metadata responses", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "telegram-media-bound-"));
    let cancelled = false;
    const oversized = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode("x".repeat(64 * 1024 + 1))); },
      cancel() { cancelled = true; },
    });
    try {
      await assert.rejects(() => downloadTelegramAttachment("token", { fileId: "file-1", fileName: "file.bin" }, {
        directory, fetcher: async () => new Response(oversized),
      }), /size limit/);
      assert.equal(cancelled, true);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
});
