import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ConnectedAccount } from "../src/channels/adapter.js";
import { GmailAdapter, gmailQuotaOperation } from "../src/email/google-adapter.js";
import { MicrosoftGraphAdapter } from "../src/email/microsoft-adapter.js";
import { createEmailAdapterRegistry } from "../src/email/registry.js";
import { findMissingImapMessageIds } from "../src/email/native-imap-smtp-adapter.js";
import { ProviderRateLimitError, readProviderErrorDetail, readProviderResponseJson } from "../src/email/http-response.js";

const account: ConnectedAccount = {
  provider: "gmail",
  externalAccountId: "account-1",
  capabilities: ["list_conversations", "read_messages", "send_messages"],
};

describe("Gmail quota operation cost mapping", () => {
  it("separates full/raw reads from metadata/minimal reads", () => {
    assert.equal(gmailQuotaOperation("/messages/id-1?format=full"), "messages.get.full");
    assert.equal(gmailQuotaOperation("/messages/id-1?format=raw"), "messages.get.full");
    assert.equal(gmailQuotaOperation("/messages/id-1?format=metadata"), "messages.get.metadata");
    assert.equal(gmailQuotaOperation("/messages/id-1?format=minimal"), "messages.get.metadata");
    assert.equal(gmailQuotaOperation("/threads/id-1?format=full"), "threads.get.full");
    assert.equal(gmailQuotaOperation("/threads/id-1?format=metadata"), "threads.get.metadata");
    assert.equal(gmailQuotaOperation("/threads?id=ignored"), "threads.list");
  });
});

describe("bounded provider error responses", () => {
  it("reads no more than the configured byte limit", async () => {
    const response = new Response("x".repeat(4096), { status: 502 });
    const detail = await readProviderErrorDetail(response, 64);
    assert.equal(Buffer.byteLength(detail), 64);
  });

  it("returns an empty detail when the provider supplies no response body", async () => {
    const response = new Response(null, { status: 502 });
    assert.equal(await readProviderErrorDetail(response), "");
  });
});

describe("IMAP deletion reconciliation", () => {
  it("returns only indexed UIDs absent from the matching live folder inventory", () => {
    assert.deepEqual(
      findMissingImapMessageIds("INBOX", [
        "INBOX::1",
        "INBOX::2",
        "INBOX::3",
        "Sent::2",
        "INBOX::not-a-uid",
        "INBOX::4294967296",
      ], [1, 3, 0, -1, 4.5]),
      ["INBOX::2"],
    );
  });

  it("does not interpret another folder's IDs as deleted messages", () => {
    assert.deepEqual(
      findMissingImapMessageIds("Archive/2025", ["Archive/2025::7", "Archive::7"], [7]),
      [],
    );
  });
});

describe("email adapter registry", () => {
  it("routes native IMAP accounts to the direct adapter and legacy accounts to Unipile", () => {
    const registry = createEmailAdapterRegistry(
      async () => "access-token",
      async () => ({
        imap: { host: "imap.example.test", port: 993, secure: true, username: "user", password: "secret" },
        smtp: { host: "smtp.example.test", port: 587, secure: false, username: "user", password: "secret" },
      }),
    );
    const connected = {
      provider: "imap_smtp",
      externalAccountId: "native:user@example.test",
      capabilities: [],
    };
    assert.equal(registry.get("imap_smtp", { ...connected, metadata: { transport: "native" } })?.constructor.name, "NativeImapSmtpAdapter");
    assert.equal(registry.get("imap_smtp", { ...connected, metadata: {} })?.constructor.name, "UnipileEmailAdapter");
  });
});

describe("GmailAdapter", () => {
  it("bounds Gmail API requests with an abort timeout", async () => {
    let requestSignal: AbortSignal | undefined;
    const adapter = new GmailAdapter(async () => "test-token", async (_input, init) => {
      requestSignal = init?.signal as AbortSignal | undefined;
      assert.equal(init?.redirect, "error");
      return new Response(JSON.stringify({ historyId: "123456789" }), { status: 200 });
    });
    await adapter.getCurrentHistoryId(account);
    assert.ok(requestSignal);
    assert.equal(requestSignal.aborted, false);
  });
  it("consumes the explicit Gmail operation quota before making provider requests", async () => {
    const operations: string[] = [];
    let fetchCalls = 0;
    const adapter = new GmailAdapter(
      async () => "test-token",
      async () => { fetchCalls += 1; return new Response(JSON.stringify({ labels: [] }), { status: 200 }); },
      async (operation, receivedAccount) => {
        operations.push(operation);
        assert.equal(receivedAccount.metadata?.channelAccountId, "mailbox-123");
      },
    );
    await adapter.listFolders({ ...account, metadata: { channelAccountId: "mailbox-123", tenantId: "tenant-456" } });
    assert.deepEqual(operations, ["labels.list"]);
    assert.equal(fetchCalls, 1);
  });

  it("does not resolve credentials or call Gmail when the configured quota gate denies a request", async () => {
    let tokenCalls = 0;
    let fetchCalls = 0;
    const adapter = new GmailAdapter(
      async () => { tokenCalls += 1; return "test-token"; },
      async () => { fetchCalls += 1; return new Response("{}", { status: 200 }); },
      async (operation) => { assert.equal(operation, "profile.get"); throw new ProviderRateLimitError("Gmail API", "30", "Configured application quota exceeded"); },
    );
    await assert.rejects(adapter.getCurrentHistoryId(account), (error: unknown) =>
      error instanceof ProviderRateLimitError && error.retryAfterMs === 30_000);
    assert.equal(tokenCalls, 0);
    assert.equal(fetchCalls, 0);
  });

  it("uses the attachment-specific Gmail quota operation", async () => {
    const operations: string[] = [];
    const adapter = new GmailAdapter(
      async () => "test-token",
      async () => new Response(JSON.stringify({ data: Buffer.from("file").toString("base64url"), size: 4 }), { status: 200 }),
      async (operation) => { operations.push(operation); },
    );
    await adapter.getAttachment({ account, messageId: "message-1", attachmentId: "attachment-1" });
    assert.deepEqual(operations, ["attachments.get"]);
  });

  it("treats Gmail quota-exceeded HTTP 403 as retryable throttling", async () => {
    const adapter = new GmailAdapter(async () => "test-token", async () =>
      new Response(JSON.stringify({ error: { code: 403, message: "User rate limit exceeded", errors: [{ reason: "userRateLimitExceeded" }] } }), { status: 403 }));
    await assert.rejects(adapter.getCurrentHistoryId(account), (error: unknown) =>
      error instanceof ProviderRateLimitError && error.status === 403 && error.retryAfterMs === undefined);
  });

  it("treats Gmail attachment quota-exceeded HTTP 403 as retryable throttling", async () => {
    const adapter = new GmailAdapter(async () => "test-token", async () =>
      new Response(JSON.stringify({ error: { code: 403, message: "Daily Limit Exceeded", errors: [{ reason: "dailyLimitExceeded" }] } }), { status: 403 }));
    await assert.rejects(
      adapter.getAttachment({ account, messageId: "message-1", attachmentId: "attachment-1" }),
      (error: unknown) => error instanceof ProviderRateLimitError && error.status === 403,
    );
  });

  it("finds Gmail quota reasons near the end of a bounded 403 error body", async () => {
    const body = JSON.stringify({ error: { message: "x".repeat(700), errors: [{ reason: "userRateLimitExceeded" }] } });
    const adapter = new GmailAdapter(async () => "test-token", async () => new Response(body, { status: 403 }));
    await assert.rejects(adapter.getCurrentHistoryId(account), (error: unknown) =>
      error instanceof ProviderRateLimitError && error.status === 403);
  });

  it("does not retry Gmail authorization 403 responses as quota exhaustion", async () => {
    const adapter = new GmailAdapter(async () => "test-token", async () =>
      new Response(JSON.stringify({ error: { code: 403, message: "Insufficient Permission", errors: [{ reason: "insufficientPermissions" }] } }), { status: 403 }));
    await assert.rejects(adapter.getCurrentHistoryId(account), (error: unknown) =>
      error instanceof Error && !(error instanceof ProviderRateLimitError) && /Gmail API 403/.test(error.message));
  });

  it("preserves Gmail Retry-After on API throttling responses", async () => {
    const adapter = new GmailAdapter(async () => "test-token", async () =>
      new Response("rate limited", { status: 429, headers: { "Retry-After": "120" } }));
    await assert.rejects(adapter.getCurrentHistoryId(account), (error: unknown) =>
      error instanceof ProviderRateLimitError && error.retryAfterMs === 120_000);
  });

  it("returns deduplicated Gmail history changes and opaque page tokens", async () => {
    let requested = "";
    const adapter = new GmailAdapter(async () => "test-token", async (input) => {
      requested = String(input);
      return new Response(JSON.stringify({
        historyId: "9002",
        nextPageToken: "opaque-next",
        history: [{
          messagesAdded: [{ message: { id: "new-1" } }],
          messagesDeleted: [{ message: { id: "deleted-1" } }],
          labelsAdded: [{ message: { id: "changed-1" } }],
          messages: [{ id: "new-1" }, { id: "changed-1" }],
        }],
      }), { status: 200 });
    });
    const result = await adapter.syncHistory({ account, startHistoryId: "9000", pageToken: "prior", maxResults: 20 });
    assert.match(requested, /history\?startHistoryId=9000/);
    assert.match(requested, /pageToken=prior/);
    assert.deepEqual(result.addedMessageIds, ["new-1"]);
    assert.deepEqual(result.changedMessageIds, ["changed-1"]);
    assert.deepEqual(result.deletedMessageIds, ["deleted-1"]);
    assert.equal(result.nextPageToken, "opaque-next");
    assert.equal(result.historyId, "9002");
  });

  it("validates Gmail history IDs before making provider requests", async () => {
    let calls = 0;
    const adapter = new GmailAdapter(async () => "test-token", async () => {
      calls += 1;
      return new Response("{}", { status: 200 });
    });
    await assert.rejects(adapter.syncHistory({ account, startHistoryId: "not-a-number" }), /Invalid Gmail start history ID/);
    assert.equal(calls, 0);
  });


  it("reads the Gmail profile history checkpoint", async () => {
    const adapter = new GmailAdapter(async () => "test-token", async (input) => {
      assert.match(String(input), /\/profile$/);
      return new Response(JSON.stringify({ historyId: "123456789" }), { status: 200 });
    });
    assert.equal(await adapter.getCurrentHistoryId(account), "123456789");
  });

  it("hydrates a Gmail message by ID for history synchronization", async () => {
    const adapter = new GmailAdapter(async () => "test-token", async (input) => {
      assert.match(String(input), /\/messages\/history-message\?format=full$/);
      return new Response(JSON.stringify({
        id: "history-message", threadId: "history-thread", internalDate: "1790000000000",
        payload: { headers: [{ name: "From", value: "sender@example.com" }, { name: "Subject", value: "History update" }] },
      }), { status: 200 });
    });
    const message = await adapter.getMessageById({ account, messageId: "history-message" });
    assert.equal(message.externalMessageId, "history-message");
    assert.equal(message.externalThreadId, "history-thread");
    assert.equal(message.subject, "History update");
  });

  it("lists labels as email folders", async () => {
    const adapter = new GmailAdapter(async () => "test-token", async (input) => {
      assert.match(String(input), /gmail\.googleapis\.com/);
      return new Response(JSON.stringify({
        labels: [{ id: "INBOX", name: "INBOX", messagesUnread: 2, messagesTotal: 9 }],
      }), { status: 200 });
    });
    const folders = await adapter.listFolders(account);
    assert.deepEqual(folders[0], { id: "INBOX", name: "INBOX", unreadCount: 2, totalCount: 9 });
  });

  it("collects participants across every message in a Gmail thread", async () => {
    const adapter = new GmailAdapter(async () => "test-token", async (input) => {
      const url = String(input);
      if (url.includes("/threads?")) {
        return new Response(JSON.stringify({ threads: [{ id: "thread-participants" }] }), { status: 200 });
      }
      return new Response(JSON.stringify({
        messages: [
          { internalDate: "1000", payload: { headers: [
            { name: "Subject", value: "Group conversation" },
            { name: "From", value: "Owner <owner@example.com>" },
            { name: "To", value: "First <first@example.com>" },
          ] } },
          { internalDate: "2000", payload: { headers: [
            { name: "From", value: "Second <second@example.com>" },
            { name: "To", value: "Owner <owner@example.com>" },
            { name: "Cc", value: "Observer <observer@example.com>, first@example.com" },
          ] } },
        ],
      }), { status: 200 });
    });
    const result = await adapter.listThreads({ account, limit: 10 });
    assert.deepEqual(result.items[0]?.participants.map((item) => item.address), [
      "owner@example.com", "first@example.com", "second@example.com", "observer@example.com",
    ]);
  });

  it("exposes nested Gmail attachment metadata on inbound messages", async () => {
    const adapter = new GmailAdapter(async () => "test-token", async () => new Response(JSON.stringify({
      id: "thread-files",
      messages: [{
        id: "message-files",
        threadId: "thread-files",
        payload: {
          mimeType: "multipart/mixed",
          parts: [
            { mimeType: "text/plain", body: { data: Buffer.from("hello").toString("base64url") } },
            {
              mimeType: "multipart/related",
              parts: [{
                mimeType: "application/pdf",
                filename: "report.pdf",
                body: { attachmentId: "gmail-attachment-1", size: 1234 },
              }],
            },
          ],
        },
      }],
    }), { status: 200 }));
    const result = await adapter.listThreadMessages({ account, threadId: "thread-files", limit: 10 });
    assert.deepEqual(result.items[0]?.attachments, [{
      fileName: "report.pdf",
      mimeType: "application/pdf",
      byteSize: 1234,
      providerFileId: "gmail-attachment-1",
    }]);
  });

  it("downloads Gmail attachment bytes by provider attachment ID", async () => {
    const expected = Buffer.from("sample attachment");
    const adapter = new GmailAdapter(async () => "test-token", async (input, init) => {
      assert.match(String(input), /\/messages\/message-1\/attachments\/attachment-1$/);
      assert.equal(init?.redirect, "error");
      assert.ok(init?.signal, "Gmail attachment downloads must have a timeout");
      return new Response(JSON.stringify({
        data: expected.toString("base64url"),
        size: expected.byteLength,
      }), { status: 200 });
    });
    const result = await adapter.getAttachment({
      account,
      messageId: "message-1",
      attachmentId: "attachment-1",
    });
    assert.equal(result.contentBase64, expected.toString("base64"));
    assert.equal(Buffer.from(result.contentBase64, "base64").toString(), "sample attachment");
    assert.equal(result.byteSize, expected.byteLength);
  });

  it("cancels Gmail attachment responses rejected by declared Content-Length", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array([1])); },
      cancel() { cancelled = true; },
    });
    const adapter = new GmailAdapter(async () => "test-token", async () =>
      new Response(body, { status: 200, headers: { "content-length": String(14 * 1024 * 1024 + 1) } }));
    await assert.rejects(
      adapter.getAttachment({ account, messageId: "message-1", attachmentId: "declared-large" }),
      /10 MiB retrieval limit/,
    );
    assert.equal(cancelled, true);
  });

  it("bounds Gmail attachment error response bodies", async () => {
    const adapter = new GmailAdapter(async () => "test-token", async () =>
      new Response("x".repeat(4096), { status: 502 }));
    await assert.rejects(
      adapter.getAttachment({ account, messageId: "message-1", attachmentId: "provider-error" }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal(error.message, "Gmail API 502: " + "x".repeat(500));
        return true;
      },
    );
  });

  it("rejects Gmail attachment responses that omit content data", async () => {
    const adapter = new GmailAdapter(async () => "test-token", async () => new Response(JSON.stringify({
      size: 0,
    }), { status: 200 }));
    await assert.rejects(
      adapter.getAttachment({ account, messageId: "message-1", attachmentId: "missing-data" }),
      /without content data/,
    );
  });

  it("rejects malformed Gmail attachment base64 instead of returning partial bytes", async () => {
    const adapter = new GmailAdapter(async () => "test-token", async () => new Response(JSON.stringify({
      data: "aGVsbG8$",
      size: 5,
    }), { status: 200 }));
    await assert.rejects(
      adapter.getAttachment({ account, messageId: "message-1", attachmentId: "malformed" }),
      /malformed attachment data/,
    );
  });

  it("rejects non-canonical Gmail base64url trailing bits", async () => {
    const adapter = new GmailAdapter(async () => "test-token", async () => new Response(JSON.stringify({
      // "Zh" decodes permissively to "f", but canonical base64url is "Zg".
      data: "Zh",
      size: 1,
    }), { status: 200 }));
    await assert.rejects(
      adapter.getAttachment({ account, messageId: "message-1", attachmentId: "non-canonical" }),
      /malformed attachment data/,
    );
  });

  it("rejects Gmail attachment payloads whose declared size does not match decoded bytes", async () => {
    const adapter = new GmailAdapter(async () => "test-token", async () => new Response(JSON.stringify({
      data: Buffer.from("hello").toString("base64url"),
      size: 4,
    }), { status: 200 }));
    await assert.rejects(
      adapter.getAttachment({ account, messageId: "message-1", attachmentId: "size-mismatch" }),
      /size did not match/,
    );
  });

  it("cancels oversized streamed Gmail attachment metadata responses", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(8 * 1024 * 1024));
        controller.enqueue(new Uint8Array(7 * 1024 * 1024));
      },
      cancel() { cancelled = true; },
    });
    const adapter = new GmailAdapter(async () => "test-token", async () => new Response(body, { status: 200 }));
    await assert.rejects(
      adapter.getAttachment({ account, messageId: "message-1", attachmentId: "streamed-large" }),
      /10 MiB retrieval limit/,
    );
    assert.equal(cancelled, true);
  });

  it("rejects Gmail attachment downloads above 10 MiB", async () => {
    const adapter = new GmailAdapter(async () => "test-token", async () => new Response(JSON.stringify({
      data: Buffer.alloc(10 * 1024 * 1024 + 1).toString("base64url"),
      size: 10 * 1024 * 1024 + 1,
    }), { status: 200 }));
    await assert.rejects(
      adapter.getAttachment({ account, messageId: "message-1", attachmentId: "large-file" }),
      /10 MiB retrieval limit/,
    );
  });

  it("preserves original Gmail attachments when forwarding", async () => {
    let sendBody: { raw?: string } = {};
    const adapter = new GmailAdapter(async () => "test-token", async (input, init) => {
      const url = String(input);
      if (url.endsWith("/messages/original?format=full")) {
        return new Response(JSON.stringify({
          id: "original",
          snippet: "Original body",
          payload: {
            mimeType: "multipart/mixed",
            parts: [
              { mimeType: "text/plain", body: { data: Buffer.from("Original body").toString("base64url") } },
              {
                mimeType: "text/plain",
                filename: "notes.txt",
                body: { attachmentId: "attachment-1", size: 11 },
              },
            ],
          },
        }), { status: 200 });
      }
      if (url.endsWith("/messages/original/attachments/attachment-1")) {
        return new Response(JSON.stringify({
          data: Buffer.from("sample file").toString("base64url"),
          size: 11,
        }), { status: 200 });
      }
      assert.match(url, /\/messages\/send$/);
      sendBody = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ id: "forwarded", threadId: "thread-forwarded" }), { status: 200 });
    });
    const result = await adapter.forward({
      account,
      to: [{ address: "recipient@example.com" }],
      subject: "Fwd: Original",
      textBody: "Please see attached",
      idempotencyKey: "gmail-forward-1",
      forwardedMessageId: "original",
    });
    assert.equal(result.externalMessageId, "forwarded");
    assert.ok(sendBody.raw);
    const mime = Buffer.from(sendBody.raw, "base64url").toString("utf8");
    assert.match(mime, /filename="notes.txt"/);
    assert.match(mime, /c2FtcGxlIGZpbGU=?/);
  });

  it("sends a Gmail message using the messages send endpoint", async () => {
    let requestBody = "";
    const adapter = new GmailAdapter(async () => "test-token", async (input, init) => {
      assert.match(String(input), /\/messages\/send$/);
      requestBody = String(init?.body ?? "");
      return new Response(JSON.stringify({ id: "sent-1", threadId: "thread-1" }), { status: 200 });
    });
    const result = await adapter.sendEmail({
      account, to: [{ address: "person@example.com" }], subject: "Hello",
      textBody: "Test message", idempotencyKey: "send-1",
    });
    assert.equal(result.externalMessageId, "sent-1");
    assert.ok(JSON.parse(requestBody).raw);
  });

  it("sends HTML and plain text as multipart alternatives", async () => {
    let raw = "";
    const adapter = new GmailAdapter(async () => "test-token", async (_input, init) => {
      raw = Buffer.from(JSON.parse(String(init?.body)).raw, "base64url").toString("utf8");
      return new Response(JSON.stringify({ id: "html-1", threadId: "thread-html" }), { status: 200 });
    });
    await adapter.sendEmail({
      account,
      to: [{ address: "person@example.com", name: 'A "quoted" name' }],
      subject: "Café update",
      textBody: "Plain version",
      htmlBody: "<p>Rich version</p>",
      idempotencyKey: "html-send-1",
    });
    assert.match(raw, /Content-Type: multipart\/alternative/);
    assert.match(raw, /Content-Type: text\/plain; charset=UTF-8/);
    assert.match(raw, /Content-Type: text\/html; charset=UTF-8/);
    assert.match(raw, /Subject: =\?UTF-8\?B\?/);
    assert.ok(raw.includes(Buffer.from("Plain version").toString("base64")));
    assert.ok(raw.includes(Buffer.from("<p>Rich version</p>").toString("base64")));
    assert.match(raw, /A \\"quoted\\" name/);
  });

  it("wraps Gmail attachments in multipart/mixed and preserves the message body", async () => {
    let raw = "";
    const adapter = new GmailAdapter(async () => "test-token", async (_input, init) => {
      raw = Buffer.from(JSON.parse(String(init?.body)).raw, "base64url").toString("utf8");
      return new Response(JSON.stringify({ id: "attachment-1", threadId: "thread-attachment" }), { status: 200 });
    });
    await adapter.sendEmail({
      account,
      to: [{ address: "person@example.com" }],
      subject: "File attached",
      textBody: "See the file",
      attachments: [{
        fileName: "résumé.pdf",
        mimeType: "application/pdf",
        contentBase64: Buffer.from("sample PDF bytes").toString("base64"),
      }],
      idempotencyKey: "attachment-send-1",
    });
    assert.match(raw, /Content-Type: multipart\/mixed; boundary=/);
    assert.match(raw, /Content-Type: text\/plain; charset=UTF-8/);
    assert.match(raw, /Content-Disposition: attachment;/);
    assert.match(raw, /filename\*=UTF-8''r%C3%A9sum%C3%A9\.pdf/);
    assert.ok(raw.includes(Buffer.from("See the file").toString("base64")));
    assert.ok(raw.includes(Buffer.from("sample PDF bytes").toString("base64")));
  });

  it("reply-all includes the original sender and other recipients without replying to the mailbox", async () => {
    let sendBody = "";
    let call = 0;
    const adapter = new GmailAdapter(async () => "test-token", async (_input, init) => {
      call += 1;
      if (call === 1) {
        return new Response(JSON.stringify({
          id: "original-2",
          threadId: "thread-2",
          payload: { headers: [
            { name: "From", value: '"Sender" <sender@example.com>' },
            { name: "To", value: "Mailbox <me@example.com>, teammate@example.com" },
            { name: "Cc", value: "observer@example.com" },
            { name: "Message-ID", value: "<original2@example.com>" },
            { name: "Subject", value: "Team update" },
          ] },
        }), { status: 200 });
      }
      sendBody = String(init?.body ?? "");
      return new Response(JSON.stringify({ id: "reply-all-1", threadId: "thread-2" }), { status: 200 });
    });
    const result = await adapter.replyAll({
      account: { ...account, address: "me@example.com" },
      to: [{ address: "sender@example.com" }],
      subject: "Re: Team update",
      textBody: "Thanks",
      inReplyTo: "original-2",
      threadId: "thread-2",
      idempotencyKey: "reply-all-1",
    });
    const raw = Buffer.from(JSON.parse(sendBody).raw, "base64url").toString("utf8");
    assert.equal(result.threadId, "thread-2");
    assert.match(raw, /To: "Sender" <sender@example\.com>/);
    assert.match(raw, /Cc: teammate@example\.com, observer@example\.com/);
    assert.doesNotMatch(raw, /me@example\.com/);
    assert.match(raw, /In-Reply-To: <original2@example\.com>/);
  });

  it("threads Gmail replies with RFC message headers", async () => {
    let sendBody = "";
    let call = 0;
    const adapter = new GmailAdapter(async () => "test-token", async (_input, init) => {
      call += 1;
      if (call === 1) {
        return new Response(JSON.stringify({
          id: "original-1",
          threadId: "thread-1",
          payload: { headers: [
            { name: "Message-ID", value: "<original@example.com>" },
            { name: "References", value: "<older@example.com>" },
            { name: "Subject", value: "Question" },
          ] },
        }), { status: 200 });
      }
      sendBody = String(init?.body ?? "");
      return new Response(JSON.stringify({ id: "reply-1", threadId: "thread-1" }), { status: 200 });
    });
    const result = await adapter.reply({
      account,
      to: [{ address: "person@example.com" }],
      subject: "Re: Question",
      textBody: "A reply",
      inReplyTo: "original-1",
      threadId: "thread-1",
      idempotencyKey: "reply-1",
    });
    const raw = Buffer.from(JSON.parse(sendBody).raw, "base64url").toString("utf8");
    assert.equal(result.threadId, "thread-1");
    assert.match(raw, /In-Reply-To: <original@example\.com>/);
    assert.match(raw, /References: <older@example\.com> <original@example\.com>/);
  });
});

describe("MicrosoftGraphAdapter", () => {
  it("bounds Microsoft Graph requests with an abort timeout", async () => {
    let requestSignal: AbortSignal | undefined;
    const adapter = new MicrosoftGraphAdapter(async () => "test-token", async (_input, init) => {
      requestSignal = init?.signal as AbortSignal | undefined;
      assert.equal(init?.redirect, "error");
      return new Response(JSON.stringify({ value: [] }), { status: 200 });
    });
    await adapter.listFolders(account);
    assert.ok(requestSignal);
    assert.equal(requestSignal.aborted, false);
  });
  it("consumes the explicit Microsoft Graph operation quota before making provider requests", async () => {
    const operations: string[] = [];
    let fetchCalls = 0;
    const adapter = new MicrosoftGraphAdapter(
      async () => "test-token",
      async () => { fetchCalls += 1; return new Response(JSON.stringify({ value: [] }), { status: 200 }); },
      async (operation, receivedAccount) => {
        operations.push(operation);
        assert.equal(receivedAccount.provider, "outlook");
      },
    );
    await adapter.listFolders({ ...account, provider: "outlook" });
    assert.deepEqual(operations, ["folders.list"]);
    assert.equal(fetchCalls, 1);
  });

  it("blocks Microsoft Graph requests before token resolution when quota is denied", async () => {
    let tokenCalls = 0;
    let fetchCalls = 0;
    const adapter = new MicrosoftGraphAdapter(
      async () => { tokenCalls += 1; return "test-token"; },
      async () => { fetchCalls += 1; return new Response("{}", { status: 200 }); },
      async (operation) => { assert.equal(operation, "folders.list"); throw new ProviderRateLimitError("Microsoft Graph", "15", "Configured application quota exceeded"); },
    );
    await assert.rejects(adapter.listFolders({ ...account, provider: "outlook" }), (error: unknown) =>
      error instanceof ProviderRateLimitError && error.retryAfterMs === 15_000);
    assert.equal(tokenCalls, 0);
    assert.equal(fetchCalls, 0);
  });

  it("uses a separate Microsoft Graph attachment-download quota operation", async () => {
    const operations: string[] = [];
    const adapter = new MicrosoftGraphAdapter(
      async () => "test-token",
      async () => new Response(new Uint8Array([1, 2, 3]), { status: 200 }),
      async (operation) => { operations.push(operation); },
    );
    const result = await adapter.getAttachment({ account: { ...account, provider: "outlook" }, messageId: "m-1", attachmentId: "a-1" });
    assert.deepEqual(operations, ["attachments.get"]);
    assert.equal(result.byteSize, 3);
  });

  it("preserves Microsoft Graph Retry-After on API throttling responses", async () => {
    const outlookAccount = { ...account, provider: "outlook" };
    const adapter = new MicrosoftGraphAdapter(async () => "test-token", async () =>
      new Response("rate limited", { status: 429, headers: { "Retry-After": "Thu, 17 Dec 2026 00:02:00 GMT" } }));
    await assert.rejects(adapter.listFolders(outlookAccount), (error: unknown) =>
      error instanceof ProviderRateLimitError && typeof error.retryAfterMs === "number" && error.retryAfterMs >= 0);
  });

  it("reads one page of Outlook folder delta changes and returns opaque continuation tokens", async () => {
    const requested: string[] = [];
    const adapter = new MicrosoftGraphAdapter(async () => "test-token", async (input) => {
      requested.push(String(input));
      return new Response(JSON.stringify({
        value: [
          { id: "m-new", conversationId: "c-1", subject: "New message" },
          { id: "m-deleted", conversationId: "", "@removed": { reason: "deleted" } },
        ],
        "@odata.nextLink": "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$skiptoken=opaque",
      }), { status: 200 });
    });
    const result = await adapter.syncFolderDelta({
      account: { ...account, provider: "outlook", address: "owner@example.com" },
      folderId: "inbox",
      pageSize: 25,
    });
    assert.match(requested[0]!, /mailFolders\/inbox\/messages\/delta\?/);
    assert.equal(result.items[0]?.externalMessageId, "m-new");
    assert.deepEqual(result.deletedMessageIds, ["m-deleted"]);
    assert.equal(result.nextCursor, "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$skiptoken=opaque");
    assert.equal(result.deltaCursor, undefined);
  });

  it("accepts a completed Outlook delta link and rejects a non-delta cursor", async () => {
    let requested = "";
    const adapter = new MicrosoftGraphAdapter(async () => "test-token", async (input) => {
      requested = String(input);
      return new Response(JSON.stringify({
        value: [],
        "@odata.deltaLink": "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=opaque",
      }), { status: 200 });
    });
    const cursor = "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=prior";
    const result = await adapter.syncFolderDelta({
      account: { ...account, provider: "outlook" },
      folderId: "inbox",
      cursor,
    });
    assert.equal(requested, cursor);
    assert.equal(result.deltaCursor, "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=opaque");
    await assert.rejects(adapter.syncFolderDelta({
      account: { ...account, provider: "outlook" },
      folderId: "inbox",
      cursor: "https://graph.microsoft.com/v1.0/me/messages?$skip=10",
    }), /Invalid Microsoft Graph delta cursor/);
    await assert.rejects(adapter.syncFolderDelta({
      account: { ...account, provider: "outlook" },
      folderId: "inbox",
      cursor: "https://graph.microsoft.com/v1.0/me/mailFolders/sentitems/messages/delta?$skiptoken=foreign",
    }), /Invalid Microsoft Graph delta cursor/);
  });


  it("follows only Microsoft Graph pagination URLs for Outlook threads", async () => {
    let requested = "";
    const adapter = new MicrosoftGraphAdapter(async () => "test-token", async (input) => {
      requested = String(input);
      return new Response(JSON.stringify({ value: [] }), { status: 200 });
    });
    await adapter.listThreads({
      account: { ...account, provider: "outlook" },
      cursor: "https://graph.microsoft.com/v1.0/me/messages?$skip=25",
      limit: 10,
    });
    assert.equal(requested, "https://graph.microsoft.com/v1.0/me/messages?$skip=25");
    await assert.rejects(
      adapter.listThreads({
        account: { ...account, provider: "outlook" },
        cursor: "https://graph.microsoft.com.evil.example/v1.0/me/messages?$skip=25",
        limit: 10,
      }),
      /Invalid Microsoft Graph pagination cursor/,
    );
    await assert.rejects(
      adapter.listThreads({
        account: { ...account, provider: "outlook" },
        cursor: "https://attacker.example/v1.0/me/messages",
        limit: 10,
      }),
      /Invalid Microsoft Graph pagination cursor/,
    );
  });

  it("rejects untrusted pagination URLs when loading Outlook thread messages", async () => {
    let calls = 0;
    const adapter = new MicrosoftGraphAdapter(async () => "test-token", async () => {
      calls += 1;
      return new Response(JSON.stringify({ value: [] }), { status: 200 });
    });
    await assert.rejects(
      adapter.listThreadMessages({
        account: { ...account, provider: "outlook" },
        threadId: "conversation-1",
        cursor: "https://attacker.example/v1.0/me/messages",
        limit: 10,
      }),
      /Invalid Microsoft Graph pagination cursor/,
    );
    assert.equal(calls, 0);
  });

  it("orders Outlook thread messages newest first for older-message pagination", async () => {
    let requested = "";
    const adapter = new MicrosoftGraphAdapter(async () => "test-token", async (input) => {
      requested = String(input);
      return new Response(JSON.stringify({
        value: [
          { id: "newer", conversationId: "conversation-1", receivedDateTime: "2026-12-04T10:00:00Z" },
          { id: "older", conversationId: "conversation-1", receivedDateTime: "2026-12-03T10:00:00Z" },
        ],
        "@odata.nextLink": "https://graph.microsoft.com/v1.0/me/messages?$skiptoken=older",
      }), { status: 200 });
    });
    const page = await adapter.listThreadMessages({
      account: { ...account, provider: "outlook" },
      threadId: "conversation-1",
      limit: 50,
    });
    assert.match(requested, /%24orderby=receivedDateTime\+desc/);
    assert.deepEqual(page.items.map((item) => item.externalMessageId), ["newer", "older"]);
    assert.equal(page.nextCursor, "https://graph.microsoft.com/v1.0/me/messages?$skiptoken=older");
  });

  it("lists Outlook folders", async () => {
    const adapter = new MicrosoftGraphAdapter(async () => "test-token", async (input) => {
      assert.match(String(input), /graph\.microsoft\.com\/v1\.0\/me\/mailFolders/);
      return new Response(JSON.stringify({
        value: [{ id: "inbox-id", displayName: "Inbox", unreadItemCount: 1, totalItemCount: 4 }],
      }), { status: 200 });
    });
    const folders = await adapter.listFolders({ ...account, provider: "outlook" });
    assert.equal(folders[0]?.name, "Inbox");
    assert.equal(folders[0]?.unreadCount, 1);
  });

  it("collects Outlook thread senders, To, and Cc recipients", async () => {
    const adapter = new MicrosoftGraphAdapter(async () => "test-token", async (input) => {
      assert.match(String(input), /graph\.microsoft\.com\/v1\.0\/me\/messages/);
      return new Response(JSON.stringify({
        value: [
          {
            id: "outlook-1", conversationId: "conversation-1", subject: "Project", receivedDateTime: "2026-12-03T10:00:00Z",
            from: { emailAddress: { name: "Sender", address: "sender@example.com" } },
            toRecipients: [{ emailAddress: { address: "owner@example.com" } }],
          },
          {
            id: "outlook-2", conversationId: "conversation-1", subject: "Project", sentDateTime: "2026-12-04T11:00:00Z",
            from: { emailAddress: { name: "Owner", address: "owner@example.com" } },
            toRecipients: [{ emailAddress: { address: "sender@example.com" } }],
            ccRecipients: [{ emailAddress: { name: "Observer", address: "observer@example.com" } }],
          },
        ],
      }), { status: 200 });
    });
    const result = await adapter.listThreads({ account: { ...account, provider: "outlook" }, limit: 10 });
    assert.deepEqual(result.items[0]?.participants.map((item) => item.address), [
      "sender@example.com", "owner@example.com", "observer@example.com",
    ]);
    assert.equal(result.items[0]?.lastMessageAt?.toISOString(), "2026-12-04T11:00:00.000Z");
  });

  it("maps Outlook sent and received timestamps with provider fallbacks", async () => {
    const adapter = new MicrosoftGraphAdapter(async () => "test-token", async (input) => {
      assert.match(String(input), /sentDateTime/);
      return new Response(JSON.stringify({
        value: [
          {
            id: "outbound-1", conversationId: "conversation-1", subject: "Project",
            sentDateTime: "2026-12-04T12:00:00Z",
            from: { emailAddress: { address: "owner@example.com" } },
          },
          {
            id: "inbound-1", conversationId: "conversation-1", subject: "Project",
            sentDateTime: "2026-12-04T12:30:00Z",
            from: { emailAddress: { address: "sender@example.com" } },
          },
        ],
      }), { status: 200 });
    });
    const result = await adapter.listThreadMessages({
      account: { ...account, provider: "outlook", address: "owner@example.com" },
      threadId: "conversation-1",
      limit: 10,
    });
    assert.equal(result.items[0]?.sentAt?.toISOString(), "2026-12-04T12:00:00.000Z");
    assert.equal(result.items[0]?.receivedAt, undefined);
    assert.equal(result.items[1]?.receivedAt?.toISOString(), "2026-12-04T12:30:00.000Z");
    assert.equal(result.items[1]?.sentAt, undefined);
  });

  it("loads Outlook file attachment metadata for inbound messages", async () => {
    let call = 0;
    const adapter = new MicrosoftGraphAdapter(async () => "test-token", async (input) => {
      call += 1;
      if (call === 1) {
        assert.match(String(input), /\/me\/messages\?/);
        return new Response(JSON.stringify({
          value: [{
            id: "outlook-message-1",
            conversationId: "conversation-files",
            hasAttachments: true,
            from: { emailAddress: { address: "sender@example.com" } },
          }],
        }), { status: 200 });
      }
      assert.match(String(input), /\/me\/messages\/outlook-message-1\/attachments\?/);
      return new Response(JSON.stringify({
        value: [{
          id: "graph-file-1",
          name: "report.xlsx",
          contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          size: 4096,
          "@odata.type": "#microsoft.graph.fileAttachment",
        }],
      }), { status: 200 });
    });
    const result = await adapter.listThreadMessages({
      account: { ...account, provider: "outlook" },
      threadId: "conversation-files",
      limit: 10,
    });
    assert.deepEqual(result.items[0]?.attachments, [{
      fileName: "report.xlsx",
      mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      byteSize: 4096,
      providerFileId: "graph-file-1",
    }]);
  });

  it("downloads Outlook attachment bytes from the Graph value endpoint", async () => {
    const expected = Buffer.from("outlook attachment");
    const adapter = new MicrosoftGraphAdapter(async () => "test-token", async (input, init) => {
      assert.match(String(input), /\/attachments\/graph-file-1\/\$value$/);
      assert.equal(init?.headers && (init.headers as Record<string, string>).Authorization, "Bearer test-token");
      assert.equal(init?.redirect, "error");
      assert.ok(init?.signal, "Outlook attachment downloads must have a timeout");
      return new Response(expected, { status: 200 });
    });
    const result = await adapter.getAttachment({
      account: { ...account, provider: "outlook" },
      messageId: "outlook-message-1",
      attachmentId: "graph-file-1",
    });
    assert.equal(Buffer.from(result.contentBase64, "base64").toString(), "outlook attachment");
    assert.equal(result.byteSize, expected.byteLength);
  });

  it("cancels Outlook attachment responses rejected by declared Content-Length", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array([1])); },
      cancel() { cancelled = true; },
    });
    const adapter = new MicrosoftGraphAdapter(async () => "test-token", async () =>
      new Response(body, { status: 200, headers: { "content-length": String(10 * 1024 * 1024 + 1) } }));
    await assert.rejects(
      adapter.getAttachment({
        account: { ...account, provider: "outlook" },
        messageId: "message-1",
        attachmentId: "declared-large",
      }),
      /10 MiB retrieval limit/,
    );
    assert.equal(cancelled, true);
  });

  it("bounds Outlook attachment error response bodies", async () => {
    const adapter = new MicrosoftGraphAdapter(async () => "test-token", async () =>
      new Response("x".repeat(4096), { status: 502 }));
    await assert.rejects(
      adapter.getAttachment({
        account: { ...account, provider: "outlook" },
        messageId: "message-1",
        attachmentId: "provider-error",
      }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal(error.message, "Microsoft Graph 502: " + "x".repeat(500));
        return true;
      },
    );
  });

  it("cancels streamed Outlook attachment downloads above 10 MiB", async () => {
    let cancelled = false;
    const adapter = new MicrosoftGraphAdapter(async () => "test-token", async () => new Response(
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
      adapter.getAttachment({
        account: { ...account, provider: "outlook" },
        messageId: "message-1",
        attachmentId: "large-file",
      }),
      /10 MiB retrieval limit/,
    );
    assert.equal(cancelled, true);
  });

  it("sends Outlook mail through Microsoft Graph", async () => {
    let requestBody = "";
    const adapter = new MicrosoftGraphAdapter(async () => "test-token", async (input, init) => {
      assert.match(String(input), /\/me\/sendMail$/);
      assert.equal(init?.method, "POST");
      requestBody = String(init?.body ?? "");
      return new Response(null, { status: 202 });
    });
    const result = await adapter.sendEmail({
      account: { ...account, provider: "outlook" },
      to: [{ address: "person@example.com" }],
      subject: "Hello",
      textBody: "Test message",
      idempotencyKey: "send-2",
    });
    assert.equal(result.externalMessageId, "accepted-send-2");
    assert.equal(JSON.parse(requestBody).message.subject, "Hello");
  });
  it("includes file attachments in Microsoft Graph sendMail payloads", async () => {
    let requestBody = "";
    const adapter = new MicrosoftGraphAdapter(async () => "test-token", async (_input, init) => {
      requestBody = String(init?.body ?? "");
      return new Response(null, { status: 202 });
    });
    await adapter.sendEmail({
      account: { ...account, provider: "outlook" },
      to: [{ address: "person@example.com" }],
      subject: "Report",
      textBody: "See attached",
      attachments: [{
        fileName: "report.pdf",
        mimeType: "application/pdf",
        contentBase64: Buffer.from("PDF bytes").toString("base64"),
      }],
      idempotencyKey: "send-attachment-2",
    });
    const message = JSON.parse(requestBody).message;
    assert.deepEqual(message.attachments, [{
      "@odata.type": "#microsoft.graph.fileAttachment",
      name: "report.pdf",
      contentType: "application/pdf",
      contentBytes: Buffer.from("PDF bytes").toString("base64"),
    }]);
  });

});

describe("bounded provider JSON responses", () => {
  it("cancels oversized JSON response streams before parsing", async () => {
    let cancelled = false;
    const response = new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode("x".repeat(1024 + 1))); },
      cancel() { cancelled = true; },
    }));
    await assert.rejects(() => readProviderResponseJson(response, 1024), /size limit/);
    assert.equal(cancelled, true);
  });
});
