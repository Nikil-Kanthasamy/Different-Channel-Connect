import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { UnipileEmailAdapter } from "../src/email/unipile-email-adapter.js";
import type { ConnectedAccount } from "../src/channels/adapter.js";
import { ProviderRateLimitError } from "../src/email/http-response.js";

const account: ConnectedAccount = {
  provider: "imap_smtp",
  externalAccountId: "acc_imap",
  address: "owner@example.com",
  capabilities: ["list_conversations", "read_messages", "send_messages"],
};

describe("UnipileEmailAdapter", () => {
  it("lists IMAP folders and threads using folder-scoped email listing", async () => {
    process.env.UNIPILE_DSN = "api.unipile.com";
    process.env.UNIPILE_ACCESS_TOKEN = "test-key";
    const adapter = new UnipileEmailAdapter(async (input) => {
      const url = String(input);
      if (url.endsWith("/folders?limit=100")) {
        return new Response(JSON.stringify({ items: [{ id: "INBOX", name: "Inbox", role: "INBOX" }] }), { status: 200 });
      }
      assert.match(url, /\/v2\/acc_imap\/folders\/INBOX\/emails\?/);
      return new Response(JSON.stringify({
        items: [{
          id: "mail-1",
          thread_id: "thread-1",
          subject: "Hello",
          date: "2026-12-01T10:00:00.000Z",
          from_attendee: { identifier: "sender@example.com", display_name: "Sender" },
          is_unread: true,
        }],
      }), { status: 200 });
    });
    const folders = await adapter.listFolders(account);
    assert.equal(folders[0]?.id, "INBOX");
    const threads = await adapter.listThreads({ account, limit: 20 });
    assert.equal(threads.items[0]?.externalThreadId, "INBOX::thread-1");
    assert.equal(threads.items[0]?.subject, "Hello");
  });

  it("consumes the explicit Unipile email operation quota before provider requests", async () => {
    process.env.UNIPILE_DSN = "api.unipile.com";
    process.env.UNIPILE_ACCESS_TOKEN = "test-key";
    const operations: string[] = [];
    let fetchCalls = 0;
    const adapter = new UnipileEmailAdapter(
      async () => { fetchCalls += 1; return new Response(JSON.stringify({ items: [] }), { status: 200 }); },
      async (operation, receivedAccount) => {
        operations.push(operation);
        assert.equal(receivedAccount.externalAccountId, account.externalAccountId);
      },
    );
    await adapter.listFolders(account);
    assert.deepEqual(operations, ["folders.list"]);
    assert.equal(fetchCalls, 1);
  });

  it("blocks Unipile calls before the API key is used or a request is made when quota is denied", async () => {
    process.env.UNIPILE_DSN = "api.unipile.com";
    process.env.UNIPILE_ACCESS_TOKEN = "test-key";
    let fetchCalls = 0;
    const adapter = new UnipileEmailAdapter(
      async () => { fetchCalls += 1; return new Response("{}", { status: 200 }); },
      async (operation) => {
        assert.equal(operation, "folders.list");
        throw new ProviderRateLimitError("Unipile", "20", "Configured application quota exceeded");
      },
    );
    await assert.rejects(adapter.listFolders(account), (error: unknown) =>
      error instanceof ProviderRateLimitError && error.retryAfterMs === 20_000);
    assert.equal(fetchCalls, 0);
  });

  it("uses the attachment-download quota operation for Unipile media retrieval", async () => {
    process.env.UNIPILE_DSN = "api.unipile.com";
    process.env.UNIPILE_ACCESS_TOKEN = "test-key";
    const operations: string[] = [];
    const adapter = new UnipileEmailAdapter(
      async () => new Response(new Uint8Array([1, 2]), { status: 200 }),
      async (operation) => { operations.push(operation); },
    );
    await adapter.getAttachment({ account, messageId: "email-1", attachmentId: "attachment-1" });
    assert.deepEqual(operations, ["attachments.get"]);
  });

  it("downloads an IMAP email attachment through the v2 attachment endpoint", async () => {
    process.env.UNIPILE_DSN = "api.unipile.com";
    process.env.UNIPILE_ACCESS_TOKEN = "test-key";
    const expected = Buffer.from("imap attachment bytes");
    const adapter = new UnipileEmailAdapter(async (input, init) => {
      assert.equal(
        String(input),
        "https://api.unipile.com/v2/acc_imap/emails/email-1/attachments/attachment-1",
      );
      assert.equal(new Headers(init?.headers).get("X-API-KEY"), "test-key");
      assert.equal(init?.redirect, "error");
      assert.ok(init?.signal, "Unipile attachment downloads must have a timeout");
      return new Response(expected, { status: 200, headers: { "Content-Type": "application/octet-stream" } });
    });
    const result = await adapter.getAttachment({
      account,
      messageId: "email-1",
      attachmentId: "attachment-1",
    });
    assert.equal(Buffer.from(result.contentBase64, "base64").toString(), "imap attachment bytes");
    assert.equal(result.byteSize, expected.byteLength);
  });

  it("preserves Retry-After when Unipile attachment downloads are throttled", async () => {
    process.env.UNIPILE_DSN = "api.unipile.com";
    process.env.UNIPILE_ACCESS_TOKEN = "test-key";
    const adapter = new UnipileEmailAdapter(async () => new Response("rate limited", {
      status: 429,
      headers: { "Retry-After": "30" },
    }));
    await assert.rejects(adapter.getAttachment({ account, messageId: "email-1", attachmentId: "throttled" }), (error: unknown) =>
      error instanceof ProviderRateLimitError && error.retryAfterMs === 30_000);
  });

  it("cancels Unipile attachment responses rejected by declared Content-Length", async () => {
    process.env.UNIPILE_DSN = "api.unipile.com";
    process.env.UNIPILE_ACCESS_TOKEN = "test-key";
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array([1])); },
      cancel() { cancelled = true; },
    });
    const adapter = new UnipileEmailAdapter(async () => new Response(body, {
      status: 200,
      headers: { "content-length": String(10 * 1024 * 1024 + 1) },
    }));
    await assert.rejects(
      adapter.getAttachment({ account, messageId: "email-1", attachmentId: "declared-large" }),
      /10 MiB retrieval limit/,
    );
    assert.equal(cancelled, true);
  });

  it("cancels streamed Unipile attachments above 10 MiB", async () => {
    process.env.UNIPILE_DSN = "api.unipile.com";
    process.env.UNIPILE_ACCESS_TOKEN = "test-key";
    let cancelled = false;
    const adapter = new UnipileEmailAdapter(async () => new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(6 * 1024 * 1024));
          controller.enqueue(new Uint8Array(5 * 1024 * 1024));
        },
        cancel() { cancelled = true; },
      }),
      { status: 200 },
    ));
    await assert.rejects(
      adapter.getAttachment({ account, messageId: "email-1", attachmentId: "too-large" }),
      /10 MiB retrieval limit/,
    );
    assert.equal(cancelled, true);
  });

  it("preserves original attachments when forwarding an Unipile email", async () => {
    process.env.UNIPILE_DSN = "api.unipile.com";
    process.env.UNIPILE_ACCESS_TOKEN = "test-key";
    let sentForm: FormData | undefined;
    const adapter = new UnipileEmailAdapter(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/emails/original-1")) {
        return new Response(JSON.stringify({
          id: "original-1",
          subject: "Original",
          body_plain: "Original body",
          attachments: [{ id: "file-1", name: "notes.txt", mime: "text/plain", size: 11 }],
        }), { status: 200 });
      }
      if (url.endsWith("/emails/original-1/attachments/file-1")) {
        return new Response(Buffer.from("sample file"), { status: 200 });
      }
      assert.equal(url, "https://api.unipile.com/v2/acc_imap/emails/send");
      assert.ok(init?.body instanceof FormData);
      sentForm = init.body;
      return new Response(JSON.stringify({ id: "forwarded-1" }), { status: 200 });
    });
    const result = await adapter.forward({
      account,
      to: [{ address: "recipient@example.com" }],
      subject: "Fwd: Original",
      textBody: "Please see attached",
      idempotencyKey: "forward-1",
      forwardedMessageId: "original-1",
    });
    assert.equal(result.externalMessageId, "forwarded-1");
    const file = sentForm?.get("attachments[0]") as File | null;
    assert.ok(file);
    assert.equal(file.name, "notes.txt");
    assert.equal(Buffer.from(await file.arrayBuffer()).toString(), "sample file");
  });

  it("uses multipart upload for Unipile email attachments", async () => {
    process.env.UNIPILE_DSN = "api.unipile.com";
    process.env.UNIPILE_ACCESS_TOKEN = "test-key";
    let requestForm: FormData | undefined;
    let contentType: string | null = null;
    const adapter = new UnipileEmailAdapter(async (_input, init) => {
      assert.ok(init?.body instanceof FormData);
      requestForm = init.body;
      contentType = new Headers(init.headers).get("Content-Type");
      return new Response(JSON.stringify({ id: "sent-with-file" }), { status: 200 });
    });
    const result = await adapter.sendEmail({
      account,
      to: [{ address: "recipient@example.com", name: "Recipient" }],
      subject: "File",
      textBody: "See attached",
      idempotencyKey: "send-file-1",
      attachments: [{
        fileName: "notes.txt",
        mimeType: "text/plain",
        contentBase64: Buffer.from("sample file").toString("base64"),
      }],
    });
    assert.equal(result.externalMessageId, "sent-with-file");
    assert.equal(contentType, null);
    assert.equal(requestForm?.get("to[0][email]"), "recipient@example.com");
    const file = requestForm?.get("attachments[0]") as File | null;
    assert.ok(file);
    assert.equal(file.name, "notes.txt");
    assert.equal(Buffer.from(await file.arrayBuffer()).toString(), "sample file");
  });

  it("includes original participants in Unipile reply-all without duplicating the mailbox owner", async () => {
    process.env.UNIPILE_DSN = "api.unipile.com";
    process.env.UNIPILE_ACCESS_TOKEN = "test-key";
    let sentBody: Record<string, unknown> = {};
    const adapter = new UnipileEmailAdapter(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/emails/original-2")) {
        return new Response(JSON.stringify({
          id: "original-2",
          from_attendee: { identifier: "sender@example.com" },
          to_attendees: [
            { identifier: "owner@example.com" },
            { identifier: "other@example.com" },
          ],
          cc_attendees: [{ identifier: "copy@example.com" }],
          headers: [{ name: "Message-ID", value: "<original-2@example.com>" }],
        }), { status: 200 });
      }
      sentBody = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ id: "reply-all-1" }), { status: 200 });
    });
    await adapter.replyAll({
      account,
      to: [{ address: "sender@example.com" }],
      subject: "Re: Original",
      textBody: "Reply",
      idempotencyKey: "reply-all-1",
      inReplyTo: "original-2",
    });
    assert.deepEqual(sentBody.to, [{ email: "sender@example.com" }]);
    assert.deepEqual(sentBody.cc, [
      { email: "other@example.com" },
      { email: "copy@example.com" },
    ]);
    assert.equal(sentBody.reply_to_provider_id, "<original-2@example.com>");
  });

  it("does not invent a provider message ID when Unipile omits it", async () => {
    process.env.UNIPILE_DSN = "api.unipile.com";
    process.env.UNIPILE_ACCESS_TOKEN = "test-key";
    let idempotencyKey = "";
    const adapter = new UnipileEmailAdapter(async (_input, init) => {
      idempotencyKey = new Headers(init?.headers).get("Idempotency-Key") ?? "";
      return new Response(JSON.stringify({ thread_id: "thread-unknown" }), { status: 200 });
    });
    await assert.rejects(
      adapter.sendEmail({
        account,
        to: [{ address: "recipient@example.com" }],
        subject: "Ambiguous response",
        textBody: "Body",
        idempotencyKey: "mail-unknown-1",
      }),
      /without returning a provider message ID/,
    );
    assert.equal(idempotencyKey, "mail-unknown-1");
  });

  it("sends an IMAP email through Unipile with provider idempotency", async () => {
    process.env.UNIPILE_DSN = "api.unipile.com";
    process.env.UNIPILE_ACCESS_TOKEN = "test-key";
    let requestBody: Record<string, unknown> = {};
    let idempotencyKey = "";
    const adapter = new UnipileEmailAdapter(async (input, init) => {
      assert.equal(String(input), "https://api.unipile.com/v2/acc_imap/emails/send");
      idempotencyKey = new Headers(init?.headers).get("Idempotency-Key") ?? "";
      requestBody = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ id: "sent-1", thread_id: "thread-1" }), { status: 200 });
    });
    const result = await adapter.sendEmail({
      account,
      to: [{ address: "recipient@example.com", name: "Recipient" }],
      subject: "Subject",
      textBody: "Body",
      idempotencyKey: "mail-send-1",
    });
    assert.equal(result.externalMessageId, "sent-1");
    assert.equal(idempotencyKey, "mail-send-1");
    assert.equal((requestBody.to as Array<{ email: string }>)[0]?.email, "recipient@example.com");
  });
});
