import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { copyMediaObject, createProviderMediaStorage, S3CompatibleMediaStorage, type MediaStorage } from "../src/channels/media-storage.js";

describe("S3-compatible media storage", () => {
  it("migrates objects with dry-run, verification, and conflict protection", async () => {
    const key = "123e4567-e89b-12d3-a456-426614174000";
    const sourceObjects = new Map([[key, Buffer.from("source-media")]]);
    const destinationObjects = new Map<string, Buffer>();
    const source: MediaStorage = {
      get: async (objectKey) => {
        const value = sourceObjects.get(objectKey);
        if (!value) throw Object.assign(new Error("missing"), { code: "ENOENT" });
        return Buffer.from(value);
      },
      put: async () => { throw new Error("source is read-only"); },
      delete: async () => { throw new Error("source is read-only"); },
    };
    const destination: MediaStorage = {
      get: async (objectKey) => {
        const value = destinationObjects.get(objectKey);
        if (!value) throw new Error("Object storage GET failed with HTTP 404");
        return Buffer.from(value);
      },
      put: async (objectKey, bytes) => { destinationObjects.set(objectKey, Buffer.from(bytes)); },
      delete: async () => undefined,
    };

    assert.equal(await copyMediaObject(source, destination, key, "image/jpeg"), "would_copy");
    assert.equal(destinationObjects.size, 0);
    assert.equal(await copyMediaObject(source, destination, key, "image/jpeg", true), "copied");
    assert.deepEqual(destinationObjects.get(key), sourceObjects.get(key));
    assert.equal(await copyMediaObject(source, destination, key, "image/jpeg", true), "already_present");
    destinationObjects.set(key, Buffer.from("different-content"));
    await assert.rejects(
      () => copyMediaObject(source, destination, key, "image/jpeg", true),
      /refusing to overwrite/,
    );
    assert.deepEqual(destinationObjects.get(key), Buffer.from("different-content"));
  });

  it("selects S3-compatible storage independently for WhatsApp and Telegram", () => {
    const names = [
      "WHATSAPP_MEDIA_STORAGE", "WHATSAPP_MEDIA_S3_ENDPOINT", "WHATSAPP_MEDIA_S3_BUCKET",
      "WHATSAPP_MEDIA_S3_REGION", "WHATSAPP_MEDIA_S3_ACCESS_KEY", "WHATSAPP_MEDIA_S3_SECRET_KEY",
      "TELEGRAM_MEDIA_STORAGE", "TELEGRAM_MEDIA_S3_ENDPOINT", "TELEGRAM_MEDIA_S3_BUCKET",
      "TELEGRAM_MEDIA_S3_REGION", "TELEGRAM_MEDIA_S3_ACCESS_KEY", "TELEGRAM_MEDIA_S3_SECRET_KEY",
    ];
    const original = new Map(names.map((name) => [name, process.env[name]]));
    try {
      for (const provider of ["WHATSAPP", "TELEGRAM"]) {
        process.env[`${provider}_MEDIA_STORAGE`] = "s3";
        process.env[`${provider}_MEDIA_S3_ENDPOINT`] = "https://objects.example.test";
        process.env[`${provider}_MEDIA_S3_BUCKET`] = "private-media-bucket";
        process.env[`${provider}_MEDIA_S3_REGION`] = "us-east-1";
        process.env[`${provider}_MEDIA_S3_ACCESS_KEY`] = "test-access";
        process.env[`${provider}_MEDIA_S3_SECRET_KEY`] = "test-secret";
      }
      assert.ok(createProviderMediaStorage("whatsapp") instanceof S3CompatibleMediaStorage);
      assert.ok(createProviderMediaStorage("telegram") instanceof S3CompatibleMediaStorage);
    } finally {
      for (const name of names) {
        const value = original.get(name);
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it("signs private object PUT, GET and DELETE requests with SigV4", async () => {
    const calls: Array<{ url: string; method: string; headers: Headers; body?: string; signal?: AbortSignal; redirect?: RequestRedirect }> = [];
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
          signal: init?.signal as AbortSignal | undefined,
          redirect: init?.redirect,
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
    for (const call of calls) {
      assert.ok(call.signal, "object storage requests must have a timeout signal");
      assert.equal(call.signal.aborted, false);
      assert.equal(call.redirect, "error");
    }
  });

  it("cancels failed object-storage response bodies", async () => {
    let cancelled = false;
    const storage = new S3CompatibleMediaStorage({
      endpoint: "https://objects.example.test", bucket: "private-media-bucket",
      region: "us-east-1", accessKey: "a", secretKey: "b",
      fetcher: async () => new Response(new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(new TextEncoder().encode("provider error")); },
        cancel() { cancelled = true; },
      }), { status: 503 }),
    });
    await assert.rejects(
      () => storage.get("123e4567-e89b-12d3-a456-426614174000"),
      /failed with HTTP 503/,
    );
    assert.equal(cancelled, true);
  });

  it("cancels oversized private object-storage downloads while streaming", async () => {
    let cancelled = false;
    const storage = new S3CompatibleMediaStorage({
      endpoint: "https://objects.example.test", bucket: "private-media-bucket",
      region: "us-east-1", accessKey: "a", secretKey: "b",
      fetcher: async () => new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(20 * 1024 * 1024));
          controller.enqueue(new Uint8Array(1));
        },
        cancel() { cancelled = true; },
      }), { status: 200 }),
    });
    await assert.rejects(
      () => storage.get("123e4567-e89b-12d3-a456-426614174000"),
      /20 MB limit/,
    );
    assert.equal(cancelled, true);
  });

  it("rejects malformed or header-injecting content types before upload", async () => {
    let requests = 0;
    const storage = new S3CompatibleMediaStorage({
      endpoint: "https://objects.example.test", bucket: "private-media-bucket",
      region: "us-east-1", accessKey: "a", secretKey: "b",
      fetcher: async () => { requests += 1; return new Response(null, { status: 200 }); },
    });
    for (const contentType of ["", "image/jpeg\r\nX-Injected: yes", "text/plain; charset=utf-8", "image", "/jpeg", "image/"]) {
      await assert.rejects(() => storage.put(
        "123e4567-e89b-12d3-a456-426614174000", Buffer.from("x"), contentType,
      ), /Invalid media content type/);
    }
    assert.equal(requests, 0, "invalid content types must be rejected before network access");
    await storage.put("123e4567-e89b-12d3-a456-426614174000", Buffer.from("x"), "image/webp");
    assert.equal(requests, 1);
  });

  it("rejects invalid request timeout configuration", () => {
    assert.throws(() => new S3CompatibleMediaStorage({
      endpoint: "https://objects.example.test", bucket: "private-media-bucket",
      region: "us-east-1", accessKey: "a", secretKey: "b", requestTimeoutMs: 0,
    }), /timeout must be a positive integer/);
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
