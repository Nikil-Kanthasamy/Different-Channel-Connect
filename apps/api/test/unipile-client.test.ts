import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { unipileRequest } from "../src/channels/unipile-client.js";

describe("Unipile API response bounds", () => {
  it("cancels successful response streams larger than the 10 MiB payload limit", async () => {
    process.env.UNIPILE_DSN = "api.unipile.com";
    process.env.UNIPILE_ACCESS_TOKEN = "test-key";
    let cancelled = false;
    const oversized = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode("x".repeat(10 * 1024 * 1024 + 1))); },
      cancel() { cancelled = true; },
    });
    await assert.rejects(() => unipileRequest("/v1/chats", {}, async () => new Response(oversized)), /size limit/);
    assert.equal(cancelled, true);
  });
});
