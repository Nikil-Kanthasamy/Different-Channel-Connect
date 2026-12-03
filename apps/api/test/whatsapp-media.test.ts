import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  downloadWhatsAppAttachment, readWhatsAppAttachment, removeWhatsAppAttachment, WHATSAPP_MAX_MEDIA_BYTES,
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

  it("rejects media URLs outside Meta's trusted HTTPS hosts", async () => {
    process.env.WHATSAPP_GRAPH_API_VERSION = "v99.0";
    await assert.rejects(() => downloadWhatsAppAttachment("token", {
      mediaId: "media-1", fileName: "x.bin",
    }, {
      fetcher: async () => new Response(JSON.stringify({ url: "https://attacker.example/file", file_size: 1 })),
    }), /invalid media download URL/);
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

  it("rejects media over the configured size limit before downloading", async () => {
    process.env.WHATSAPP_GRAPH_API_VERSION = "v99.0";
    let calls = 0;
    await assert.rejects(() => downloadWhatsAppAttachment("token", {
      mediaId: "media-1", fileName: "large.bin", byteSize: WHATSAPP_MAX_MEDIA_BYTES + 1,
    }, { fetcher: async () => { calls += 1; return new Response("{}"); } }), /exceeds the supported 20 MB limit/);
    assert.equal(calls, 0);
  });
});
