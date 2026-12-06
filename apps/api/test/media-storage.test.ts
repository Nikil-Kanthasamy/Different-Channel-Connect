import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { S3CompatibleMediaStorage } from "../src/channels/media-storage.js";

describe("S3-compatible media storage", () => {
  it("signs private object PUT, GET and DELETE requests with SigV4", async () => {
    const calls: Array<{ url: string; method: string; headers: Headers; body?: string }> = [];
    const storage = new S3CompatibleMediaStorage({
      endpoint: "https://objects.example.test",
      bucket: "private-media-bucket",
      region: "us-east-1",
      accessKey: "test-access",
      secretKey: "test-secret",
      fetcher: async (input, init) => {
        calls.push({
          url: String(input),
          method: String(init?.method),
          headers: new Headers(init?.headers),
          ...(init?.body ? { body: Buffer.from(init.body as ArrayBuffer).toString() } : {}),
        });
        return new Response(init?.method === "GET" ? Buffer.from("stored-bytes") : null, { status: init?.method === "PUT" ? 200 : init?.method === "GET" ? 200 : 204 });
      },
    });
    await storage.put("123e4567-e89b-12d3-a456-426614174000", Buffer.from("upload"), "image/jpeg");
    const downloaded = await storage.get("123e4567-e89b-12d3-a456-426614174000");
    await storage.delete("123e4567-e89b-12d3-a456-426614174000");
    assert.equal(downloaded.toString(), "stored-bytes");
    assert.equal(calls.length, 3);
    for (const call of calls) {
      assert.equal(call.url, "https://objects.example.test/private-media-bucket/123e4567-e89b-12d3-a456-426614174000");
      assert.match(call.headers.get("authorization") || "", /^AWS4-HMAC-SHA256 Credential=test-access\//);
      assert.match(call.headers.get("x-amz-date") || "", /^\d{8}T\d{6}Z$/);
      assert.ok(call.headers.get("x-amz-content-sha256"));
    }
    assert.equal(calls[0]?.headers.get("content-type"), "image/jpeg");
    assert.equal(calls[0]?.body, "upload");
    assert.deepEqual(calls.map((call) => call.method), ["PUT", "GET", "DELETE"]);
  });

  it("rejects insecure endpoints and non-opaque object keys", async () => {
    assert.throws(() => new S3CompatibleMediaStorage({
      endpoint: "http://objects.example.test", bucket: "private-media-bucket",
      region: "us-east-1", accessKey: "a", secretKey: "b",
    }), /HTTPS/);
    const storage = new S3CompatibleMediaStorage({
      endpoint: "https://objects.example.test", bucket: "private-media-bucket",
      region: "us-east-1", accessKey: "a", secretKey: "b",
      fetcher: async () => new Response(null, { status: 200 }),
    });
    await assert.rejects(() => storage.delete("../unsafe"), /Invalid media storage key/);
  });
});
