import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { extractNativeAttachment, parseNativeEmailSource } from "../src/email/native-imap-smtp-adapter.js";

describe("native IMAP MIME parsing", () => {
  it("extracts message headers, text and base64 attachment metadata", async () => {
    const raw = [
      "From: Sender <sender@example.test>",
      "To: Receiver <receiver@example.test>",
      "Subject: Native mailbox test",
      "Message-ID: <native-1@example.test>",
      "MIME-Version: 1.0",
      'Content-Type: multipart/mixed; boundary="dcc-boundary"',
      "",
      "--dcc-boundary",
      'Content-Type: text/plain; charset="utf-8"',
      "Content-Transfer-Encoding: 7bit",
      "",
      "Hello from IMAP.",
      "--dcc-boundary",
      'Content-Type: text/plain; name="notes.txt"',
      'Content-Disposition: attachment; filename="notes.txt"',
      "Content-Transfer-Encoding: base64",
      "",
      "c2FtcGxlIGZpbGU=",
      "--dcc-boundary--",
      "",
    ].join("\r\n");
    const parsed = await parseNativeEmailSource(Buffer.from(raw, "utf8"));
    assert.equal(parsed.subject, "Native mailbox test");
    assert.equal(parsed.text?.trim(), "Hello from IMAP.");
    assert.equal(parsed.messageId, "<native-1@example.test>");
    assert.equal(parsed.attachments[0]?.filename, "notes.txt");
    assert.equal(parsed.attachments[0]?.content, Buffer.from("sample file").toString("base64"));
    const downloaded = extractNativeAttachment(parsed, "0");
    assert.equal(Buffer.from(downloaded.contentBase64, "base64").toString(), "sample file");
    assert.equal(downloaded.byteSize, Buffer.byteLength("sample file"));
  });

  it("rejects invalid, missing and oversized native attachment references", async () => {
    const parsed = await parseNativeEmailSource(Buffer.from([
      "From: sender@example.test",
      "MIME-Version: 1.0",
      'Content-Type: multipart/mixed; boundary="limit-boundary"',
      "",
      "--limit-boundary",
      'Content-Type: application/octet-stream; name="large.bin"',
      'Content-Disposition: attachment; filename="large.bin"',
      "Content-Transfer-Encoding: base64",
      "",
      Buffer.alloc(10 * 1024 * 1024 + 1).toString("base64").replace(/.{1,76}/g, "      Buffer.alloc(10 * 1024 * 1024 + 1).toString("base64"),\\r\\n"),
      "--limit-boundary--",
      "",
    ].join("\\r\\n")));
    assert.throws(() => extractNativeAttachment(parsed, "-1"), /Invalid IMAP attachment reference/);
    assert.throws(() => extractNativeAttachment(parsed, "not-a-number"), /Invalid IMAP attachment reference/);
    assert.throws(() => extractNativeAttachment(parsed, "1"), /IMAP attachment was not found/);
    assert.throws(() => extractNativeAttachment(parsed, "0"), /10 MiB retrieval limit/);
  });
});
