import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { describe, it } from "node:test";
import {
  normalizeWhatsAppWebhook,
  normalizeWhatsAppStatuses,
  sendWhatsAppMedia,
  sendWhatsAppText,
  uploadWhatsAppMedia,
  verifyMetaWebhookChallenge,
  verifyMetaWebhookSignature,
} from "../src/channels/whatsapp-cloud.js";

describe("WhatsApp Cloud API primitives", () => {
  it("sends a text message using Meta's Graph API and returns the provider message ID", async () => {
    let requestBody: Record<string, unknown> = {};
    const result = await sendWhatsAppText({
      phoneNumberId: "123456789",
      accessToken: "test-token",
      recipient: "+15551234567",
      text: "Hello",
      graphApiVersion: "v23.0",
    }, async (url, init) => {
      assert.equal(String(url), "https://graph.facebook.com/v23.0/123456789/messages");
      assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer test-token");
      assert.ok(init?.signal, "Meta requests must have a bounded timeout");
      assert.equal(init?.redirect, "error");
      requestBody = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ messages: [{ id: "wamid.test" }] }), { status: 200 });
    });
    assert.equal(requestBody.messaging_product, "whatsapp");
    assert.equal(requestBody.to, "15551234567");
    assert.equal(result.externalMessageId, "wamid.test");
  });


  it("sends WhatsApp document media using a public HTTPS link and preserves the idempotency key", async () => {
    let body: Record<string, unknown> = {};
    const result = await sendWhatsAppMedia({
      phoneNumberId: "123456789",
      accessToken: "test-token",
      recipient: "+15551234567",
      graphApiVersion: "v23.0",
      idempotencyKey: "media-send-0001",
      media: {
        type: "document",
        url: "https://cdn.example.test/invoice.pdf",
        fileName: "invoice.pdf",
        caption: "Your invoice",
      },
    }, async (url, init) => {
      assert.equal(String(url), "https://graph.facebook.com/v23.0/123456789/messages");
      assert.equal(new Headers(init?.headers).get("X-Idempotency-Key"), "media-send-0001");
      body = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ messages: [{ id: "wamid.media" }] }));
    });
    assert.equal(body.type, "document");
    assert.deepEqual(body.document, {
      link: "https://cdn.example.test/invoice.pdf",
      caption: "Your invoice",
      filename: "invoice.pdf",
    });
    assert.equal(result.externalMessageId, "wamid.media");
  });

  it("uploads a workspace file to Meta and returns its media ID", async () => {
    let uploadedForm: FormData | undefined;
    const result = await uploadWhatsAppMedia({
      phoneNumberId: "123456789",
      accessToken: "test-token",
      bytes: Buffer.from("pdf-data"),
      mimeType: "application/pdf",
      fileName: "../invoice.pdf",
      graphApiVersion: "v23.0",
    }, async (url, init) => {
      assert.equal(String(url), "https://graph.facebook.com/v23.0/123456789/media");
      assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer test-token");
      assert.ok(init?.body instanceof FormData);
      uploadedForm = init?.body as FormData;
      return new Response(JSON.stringify({ id: "meta-media-123" }));
    });
    assert.equal(uploadedForm?.get("messaging_product"), "whatsapp");
    assert.equal(uploadedForm?.get("type"), "application/pdf");
    const file = uploadedForm?.get("file") as File;
    assert.equal(file.name, "invoice.pdf");
    assert.equal(file.type, "application/pdf");
    assert.equal(result.mediaId, "meta-media-123");
    assert.equal(result.byteSize, 8);
  });


  it("bounds and cancels oversized Meta response bodies for all WhatsApp send/upload operations", async () => {
    const makeResponse = () => {
      let cancelled = false;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(new TextEncoder().encode("x".repeat(20 * 1024))); },
        cancel() { cancelled = true; },
      });
      return { response: new Response(stream, { status: 502 }), wasCancelled: () => cancelled };
    };
    const cases = [
      () => {
        const body = makeResponse();
        return uploadWhatsAppMedia({
          phoneNumberId: "123456789", accessToken: "token", bytes: Buffer.from("pdf"),
          mimeType: "application/pdf", fileName: "file.pdf", graphApiVersion: "v23.0",
        }, async () => body.response).then(() => { throw new Error("expected upload failure"); }).catch(() => {
          assert.equal(body.wasCancelled(), true);
        });
      },
      () => {
        const body = makeResponse();
        return sendWhatsAppMedia({
          phoneNumberId: "123456789", accessToken: "token", recipient: "15551234567",
          graphApiVersion: "v23.0", media: { type: "image", url: "https://cdn.example.test/file.jpg" },
        }, async () => body.response).then(() => { throw new Error("expected media send failure"); }).catch(() => {
          assert.equal(body.wasCancelled(), true);
        });
      },
      () => {
        const body = makeResponse();
        return sendWhatsAppText({
          phoneNumberId: "123456789", accessToken: "token", recipient: "15551234567",
          text: "hello", graphApiVersion: "v23.0",
        }, async () => body.response).then(() => { throw new Error("expected text send failure"); }).catch(() => {
          assert.equal(body.wasCancelled(), true);
        });
      },
    ];
    for (const run of cases) await run();
  });

  it("rejects unsupported media types and oversized workspace uploads before calling Meta", async () => {
    let calls = 0;
    const fetcher = async () => { calls += 1; return new Response("{}"); };
    await assert.rejects(() => uploadWhatsAppMedia({
      phoneNumberId: "123456789", accessToken: "token", bytes: Buffer.from("x"),
      mimeType: "application/x-custom", fileName: "archive.bin", graphApiVersion: "v23.0",
    }, fetcher), /does not support this media type/);
    await assert.rejects(() => uploadWhatsAppMedia({
      phoneNumberId: "123456789", accessToken: "token", bytes: Buffer.alloc(20 * 1024 * 1024 + 1),
      mimeType: "application/pdf", fileName: "large.pdf", graphApiVersion: "v23.0",
    }, fetcher), /between 1 byte and 20 MB/);
    assert.equal(calls, 0);
  });

  it("sends a previously uploaded WhatsApp media ID without requiring a public URL", async () => {
    let body: Record<string, unknown> = {};
    await sendWhatsAppMedia({
      phoneNumberId: "123456789", accessToken: "test-token", recipient: "15551234567",
      graphApiVersion: "v23.0",
      media: { type: "image", mediaId: "meta-media-123", caption: "Uploaded photo" },
    }, async (_url, init) => {
      body = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ messages: [{ id: "wamid.uploaded" }] }));
    });
    assert.deepEqual(body.image, { id: "meta-media-123", caption: "Uploaded photo" });
  });

  it("rejects insecure or credentialed WhatsApp media URLs before calling Meta", async () => {
    for (const url of ["http://cdn.example.test/file.jpg", "https://user:pass@cdn.example.test/file.jpg", "https://cdn.example.test:8443/file.jpg"]) {
      await assert.rejects(() => sendWhatsAppMedia({
        phoneNumberId: "123456789",
        accessToken: "test-token",
        recipient: "15551234567",
        graphApiVersion: "v23.0",
        media: { type: "image", url },
      }, async () => { throw new Error("fetch must not run"); }), /HTTPS/);
    }
  });

  it("rejects captions for WhatsApp audio messages", async () => {
    await assert.rejects(() => sendWhatsAppMedia({
      phoneNumberId: "123456789",
      accessToken: "test-token",
      recipient: "15551234567",
      graphApiVersion: "v23.0",
      media: { type: "audio", url: "https://cdn.example.test/audio.ogg", caption: "Voice note" },
    }, async () => { throw new Error("fetch must not run"); }), /do not support captions/);
  });

  it("rejects invalid recipients before making a request", async () => {
    await assert.rejects(() => sendWhatsAppText({
      phoneNumberId: "123", accessToken: "token", recipient: "not-a-number",
      text: "Hello", graphApiVersion: "v23.0",
    }, async () => { throw new Error("fetch must not run"); }), /international format/);
  });

  it("validates Meta webhook verification challenges", () => {
    assert.equal(verifyMetaWebhookChallenge("subscribe", "verify-secret", "challenge-1", "verify-secret"), "challenge-1");
    assert.equal(verifyMetaWebhookChallenge("subscribe", "wrong", "challenge-1", "verify-secret"), undefined);
  });

  it("verifies the raw-body HMAC signature", () => {
    const body = Buffer.from('{"object":"whatsapp_business_account"}');
    const signature = "sha256=" + createHmac("sha256", "app-secret").update(body).digest("hex");
    assert.equal(verifyMetaWebhookSignature(body, signature, "app-secret"), true);
    assert.equal(verifyMetaWebhookSignature(body, signature, "wrong-secret"), false);
  });

  it("normalizes inbound WhatsApp text messages from webhook payloads", () => {
    const messages = normalizeWhatsAppWebhook({
      entry: [{ changes: [{ value: {
        metadata: { phone_number_id: "phone-1" },
        contacts: [{ wa_id: "15551234567", profile: { name: "Alex" } }],
        messages: [{
          id: "wamid.inbound", from: "15551234567", timestamp: "1796200000",
          type: "text", text: { body: "Hi there" },
        }],
      } }] }],
    });
    assert.equal(messages.length, 1);
    assert.equal(messages[0]?.phoneNumberId, "phone-1");
    assert.equal(messages[0]?.senderName, "Alex");
    assert.equal(messages[0]?.text, "Hi there");
  });

  it("normalizes WhatsApp document and image media metadata", () => {
    const messages = normalizeWhatsAppWebhook({
      entry: [{ changes: [{ value: {
        metadata: { phone_number_id: "phone-1" },
        messages: [
          {
            id: "wamid.document", from: "15551234567", timestamp: "1796200000",
            type: "document", document: {
              id: "media-doc", filename: "invoice.pdf", mime_type: "application/pdf",
              file_size: 4096, caption: "Invoice",
            },
          },
          {
            id: "wamid.image", from: "15551234567", timestamp: "1796200001",
            type: "image", image: { id: "media-image", mime_type: "image/jpeg", file_size: 2048, caption: "Photo" },
          },
        ],
      } }] }],
    });
    assert.equal(messages.length, 2);
    assert.deepEqual(messages[0]?.attachment, {
      mediaId: "media-doc", fileName: "invoice.pdf", mimeType: "application/pdf",
      byteSize: 4096, caption: "Invoice",
    });
    assert.equal(messages[0]?.text, "Invoice");
    assert.equal(messages[1]?.attachment?.mediaId, "media-image");
    assert.equal(messages[1]?.attachment?.fileName, "whatsapp-image.jpg");
  });
  it("normalizes delivery status updates including provider errors", () => {
    const statuses = normalizeWhatsAppStatuses({
      entry: [{ changes: [{ value: {
        metadata: { phone_number_id: "phone-1" },
        statuses: [{
          id: "wamid.outbound", status: "failed", timestamp: "1796200000",
          recipient_id: "15551234567",
          errors: [{ code: 131026, title: "Message undeliverable" }],
        }],
      } }] }],
    });
    assert.equal(statuses.length, 1);
    assert.equal(statuses[0]?.externalMessageId, "wamid.outbound");
    assert.equal(statuses[0]?.status, "failed");
    assert.equal(statuses[0]?.errorCode, "131026");
    assert.equal(statuses[0]?.errorTitle, "Message undeliverable");
  });

  it("preserves Retry-After for WhatsApp send throttling", async () => {
    await assert.rejects(() => sendWhatsAppText({
      phoneNumberId: "123456789", accessToken: "token", recipient: "+15551234567", text: "hello", graphApiVersion: "v23.0",
    }, async () => new Response(JSON.stringify({ error: { message: "Rate limit" } }), { status: 429, headers: { "Retry-After": "60" } })),
    (error: unknown) => error instanceof Error && error.name === "ProviderRateLimitError" && "retryAfterMs" in error && error.retryAfterMs === 60_000);
  });

});
