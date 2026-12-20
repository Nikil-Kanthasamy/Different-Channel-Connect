import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import express, { type RequestHandler } from "express";
import { createServer, type Server } from "node:http";
import type { PrismaClient } from "@prisma/client";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  createWhatsAppMediaRouter, downloadWhatsAppAttachment, readWhatsAppAttachment, removeWhatsAppAttachment, WHATSAPP_MAX_MEDIA_BYTES,
} from "../src/channels/whatsapp-media.js";

const originalVersion = process.env.WHATSAPP_GRAPH_API_VERSION;
afterEach(() => {
  if (originalVersion === undefined) delete process.env.WHATSAPP_GRAPH_API_VERSION;
  else process.env.WHATSAPP_GRAPH_API_VERSION = originalVersion;
});

describe("WhatsApp media handling", () => {
  it("downloads media using Meta's authenticated metadata and file endpoints", async () => {
    process.env.WHATSAPP_GRAPH_API_VERSION = "v99.0";
    const directory = await mkdtemp(path.join(os.tmpdir(), "whatsapp-media-"));
    try {
      const calls: string[] = [];
      const result = await downloadWhatsAppAttachment("access-token", {
        mediaId: "media-123", fileName: "report.pdf", mimeType: "application/pdf", byteSize: 4,
      }, {
        directory,
        fetcher: async (input, init) => {
          calls.push(String(input));
          assert.equal(new Headers(init?.headers).get("authorization"), "Bearer access-token");
          if (String(input).includes("/media-123")) {
            return new Response(JSON.stringify({
              url: "https://lookaside.fbsbx.com/whatsapp_business/attachments/file",
              mime_type: "application/pdf", file_size: 4,
            }));
          }
          return new Response(new Uint8Array([1, 2, 3, 4]));
        },
      });
      assert.equal(calls.length, 2);
      assert.equal(result.byteSize, 4);
      assert.equal(result.fileName, "report.pdf");
      assert.deepEqual(await readWhatsAppAttachment(result.storageKey, directory), Buffer.from([1, 2, 3, 4]));
      await removeWhatsAppAttachment(result.storageKey, directory);
      await assert.rejects(() => readFile(path.join(directory, result.storageKey)), { code: "ENOENT" });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("writes WhatsApp downloads through an injected shared storage adapter", async () => {
    process.env.WHATSAPP_GRAPH_API_VERSION = "v99.0";
    const writes: Array<{ key: string; bytes: Buffer; contentType: string }> = [];
    const storage = {
      put: async (key: string, bytes: Uint8Array, contentType: string) => {
        writes.push({ key, bytes: Buffer.from(bytes), contentType });
      },
      get: async () => Buffer.alloc(0),
      delete: async () => undefined,
    };
    const result = await downloadWhatsAppAttachment("access-token", {
      mediaId: "media-123", fileName: "photo.jpg", mimeType: "image/jpeg", byteSize: 3,
    }, {
      storage,
      fetcher: async (input) => String(input).includes("/media-123")
        ? new Response(JSON.stringify({
            url: "https://lookaside.fbsbx.com/whatsapp_business/attachments/photo",
            mime_type: "image/jpeg", file_size: 3,
          }))
        : new Response(new Uint8Array([1, 2, 3])),
    });
    assert.equal(writes.length, 1);
    assert.equal(writes[0]?.key, result.storageKey);
    assert.equal(writes[0]?.contentType, "image/jpeg");
    assert.deepEqual(writes[0]?.bytes, Buffer.from([1, 2, 3]));
  });

  it("rejects malformed MIME metadata before storing media bytes", async () => {
    process.env.WHATSAPP_GRAPH_API_VERSION = "v99.0";
    const directory = await mkdtemp(path.join(os.tmpdir(), "whatsapp-invalid-mime-"));
    try {
      await assert.rejects(() => downloadWhatsAppAttachment("token", {
        mediaId: "media-mime", fileName: "x.bin",
      }, {
        directory,
        fetcher: async (input) => String(input).includes("/media-mime")
          ? new Response(JSON.stringify({
              url: "https://lookaside.fbsbx.com/file",
              mime_type: "application/pdf\r\nX-Injected: yes",
              file_size: 1,
            }))
          : new Response(new Uint8Array([1])),
      }), /invalid media content type/);
      assert.deepEqual(await readdir(directory), []);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rejects media URLs outside Meta's trusted HTTPS hosts", async () => {
    process.env.WHATSAPP_GRAPH_API_VERSION = "v99.0";
    await assert.rejects(() => downloadWhatsAppAttachment("token", {
      mediaId: "media-1", fileName: "x.bin",
    }, {
      fetcher: async () => new Response(JSON.stringify({ url: "https://attacker.example/file", file_size: 1 })),
    }), /invalid media download URL/);
  });


  it("rejects Facebook API hosts as media download destinations", async () => {
    process.env.WHATSAPP_GRAPH_API_VERSION = "v99.0";
    for (const url of ["https://graph.facebook.com/file", "https://attacker.facebook.com/file"]) {
      await assert.rejects(() => downloadWhatsAppAttachment("token", {
        mediaId: "media-1", fileName: "x.bin",
      }, {
        fetcher: async () => new Response(JSON.stringify({ url, file_size: 1 })),
      }), /invalid media download URL/);
    }
  });

  it("disables redirects for both authenticated Meta media requests", async () => {
    process.env.WHATSAPP_GRAPH_API_VERSION = "v99.0";
    const options: RequestInit[] = [];
    const directory = await mkdtemp(path.join(os.tmpdir(), "whatsapp-redirect-"));
    try {
      await downloadWhatsAppAttachment("token", { mediaId: "media-1", fileName: "x.bin" }, {
        directory,
        fetcher: async (input, init) => {
          options.push(init ?? {});
          return String(input).includes("/media-1")
            ? new Response(JSON.stringify({ url: "https://lookaside.fbsbx.com/file", file_size: 1 }))
            : new Response(new Uint8Array([7]));
        },
      });
      assert.equal(options.length, 2);
      assert.ok(options.every((option) => option.redirect === "error"));
      assert.ok(options.every((option) => option.signal instanceof AbortSignal));
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rejects a media response whose streamed bytes exceed the limit", async () => {
    process.env.WHATSAPP_GRAPH_API_VERSION = "v99.0";
    const directory = await mkdtemp(path.join(os.tmpdir(), "whatsapp-stream-limit-"));
    try {
      await assert.rejects(() => downloadWhatsAppAttachment("token", {
        mediaId: "media-1", fileName: "large.bin",
      }, {
        directory,
        fetcher: async (input) => String(input).includes("/media-1")
          ? new Response(JSON.stringify({ url: "https://lookaside.fbsbx.com/file" }))
          : new Response(new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new Uint8Array(WHATSAPP_MAX_MEDIA_BYTES));
                controller.enqueue(new Uint8Array([1]));
                controller.close();
              },
            })),
      }), /exceeds the supported 20 MB limit/);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("cancels a WhatsApp media response rejected by declared content length", async () => {
    process.env.WHATSAPP_GRAPH_API_VERSION = "v99.0";
    const directory = await mkdtemp(path.join(os.tmpdir(), "whatsapp-preflight-bound-"));
    let cancelled = false;
    const oversized = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array([1])); },
      cancel() { cancelled = true; },
    });
    try {
      await assert.rejects(() => downloadWhatsAppAttachment("token", { mediaId: "media-1", fileName: "large.bin" }, {
        directory,
        fetcher: async (input) => String(input).includes("/media-1")
          ? new Response(JSON.stringify({ url: "https://lookaside.fbsbx.com/file" }))
          : new Response(oversized, { headers: { "content-length": String(WHATSAPP_MAX_MEDIA_BYTES + 1) } }),
      }), /exceeds the supported 20 MB limit/);
      assert.equal(cancelled, true);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it("releases the WhatsApp media reader lock when a streamed read fails", async () => {
    process.env.WHATSAPP_GRAPH_API_VERSION = "v99.0";
    const directory = await mkdtemp(path.join(os.tmpdir(), "whatsapp-reader-release-"));
    const failedBody = new ReadableStream<Uint8Array>({
      start(controller) { controller.error(new Error("stream failure")); },
    });
    try {
      await assert.rejects(() => downloadWhatsAppAttachment("token", { mediaId: "media-1", fileName: "file.bin" }, {
        directory,
        fetcher: async (input) => String(input).includes("/media-1")
          ? new Response(JSON.stringify({ url: "https://lookaside.fbsbx.com/file" }))
          : new Response(failedBody),
      }), /stream failure/);
      assert.equal(failedBody.locked, false);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it("rejects an empty media object instead of persisting a zero-byte attachment", async () => {
    process.env.WHATSAPP_GRAPH_API_VERSION = "v99.0";
    const directory = await mkdtemp(path.join(os.tmpdir(), "whatsapp-empty-media-"));
    try {
      await assert.rejects(() => downloadWhatsAppAttachment("token", {
        mediaId: "media-empty", fileName: "empty.bin",
      }, {
        directory,
        fetcher: async (input) => String(input).includes("/media-empty")
          ? new Response(JSON.stringify({ url: "https://lookaside.fbsbx.com/file", file_size: 0 }))
          : new Response(new Uint8Array()),
      }), /empty attachment/);
      assert.deepEqual(await readdir(directory), []);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rejects media with an unexpected download size", async () => {
    process.env.WHATSAPP_GRAPH_API_VERSION = "v99.0";
    const directory = await mkdtemp(path.join(os.tmpdir(), "whatsapp-size-mismatch-"));
    try {
      await assert.rejects(() => downloadWhatsAppAttachment("token", {
        mediaId: "media-1", fileName: "x.bin",
      }, {
        directory,
        fetcher: async (input) => String(input).includes("/media-1")
          ? new Response(JSON.stringify({ url: "https://lookaside.fbsbx.com/file", file_size: 2 }))
          : new Response(new Uint8Array([1])),
      }), /does not match Meta's metadata/);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });


  it("serves stored attachments only to the owning tenant", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "whatsapp-media-route-"));
    const storageKey = randomUUID();
    const attachmentId = "attachment-1";
    await writeFile(path.join(directory, storageKey), Buffer.from("private-media"));
    const lookups: Array<Record<string, unknown>> = [];
    const prisma = {
      messageAttachment: {
        findFirst: async ({ where }: { where: Record<string, unknown> }) => {
          lookups.push(where);
          const message = where.message as { conversation: { account: { tenantId: string } } };
          if (message.conversation.account.tenantId !== "tenant-owner") return null;
          return { fileName: "private.txt\r\nX-Injected: yes", mimeType: "text/plain\r\nX-Injected: yes", storageKey };
        },
      },
    } as unknown as PrismaClient;
    const requireAuth: RequestHandler = (request, _response, next) => {
      request.auth = {
        tenantId: request.header("x-test-tenant") || "tenant-other",
        userId: "user-1", sessionId: "session-1", email: "test@example.test",
      };
      next();
    };
    const app = express();
    app.use(createWhatsAppMediaRouter(prisma, requireAuth, directory));
    const server: Server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Test server did not bind to a TCP port");
    try {
      const baseUrl = `http://127.0.0.1:${address.port}/attachments/whatsapp/${attachmentId}`;
      const denied = await fetch(baseUrl, { headers: { "x-test-tenant": "tenant-other" } });
      assert.equal(denied.status, 404);
      const allowed = await fetch(baseUrl, { headers: { "x-test-tenant": "tenant-owner" } });
      assert.equal(allowed.status, 200);
      assert.equal(await allowed.text(), "private-media");
      assert.equal(allowed.headers.get("content-type"), "application/octet-stream");
      const disposition = allowed.headers.get("content-disposition") || "";
      assert.ok(!disposition.includes("\r") && !disposition.includes("\n"));
      assert.ok(!disposition.includes("X-Injected:"));
      assert.equal(allowed.headers.get("cache-control"), "private, no-store");
      assert.equal(allowed.headers.get("x-content-type-options"), "nosniff");
      assert.equal(lookups.length, 2);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rejects media over the configured size limit before downloading", async () => {
    process.env.WHATSAPP_GRAPH_API_VERSION = "v99.0";
    let calls = 0;
    await assert.rejects(() => downloadWhatsAppAttachment("token", {
      mediaId: "media-1", fileName: "large.bin", byteSize: WHATSAPP_MAX_MEDIA_BYTES + 1,
    }, { fetcher: async () => { calls += 1; return new Response("{}"); } }), /exceeds the supported 20 MB limit/);
    assert.equal(calls, 0);
  });

  it("cancels oversized media metadata responses", async () => {
    process.env.WHATSAPP_GRAPH_API_VERSION = "v99.0";
    const directory = await mkdtemp(path.join(os.tmpdir(), "whatsapp-media-bound-"));
    let cancelled = false;
    const oversized = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode("x".repeat(64 * 1024 + 1))); },
      cancel() { cancelled = true; },
    });
    try {
      await assert.rejects(() => downloadWhatsAppAttachment("token", { mediaId: "media-1", fileName: "file.bin" }, {
        directory, fetcher: async () => new Response(oversized),
      }), /size limit/);
      assert.equal(cancelled, true);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
});
