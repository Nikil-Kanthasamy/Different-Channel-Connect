import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseNativeEmailSource } from "../src/email/native-imap-smtp-adapter.js";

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
    ].join("\\r\\n");
    const parsed = await parseNativeEmailSource(Buffer.from(raw, "utf8"));
    assert.equal(parsed.subject, "Native mailbox test");
    assert.equal(parsed.text?.trim(), "Hello from IMAP.");
    assert.equal(parsed.messageId, "<native-1@example.test>");
    assert.equal(parsed.attachments[0]?.filename, "notes.txt");
    assert.equal(parsed.attachments[0]?.content, Buffer.from("sample file").toString("base64"));
  });
});
