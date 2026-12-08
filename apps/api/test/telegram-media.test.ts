import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  downloadTelegramAttachment, extractTelegramFile, removeTelegramAttachment, TELEGRAM_MAX_FILE_BYTES,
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
});
