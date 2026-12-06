import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { extractNativeAttachment, findMissingImapMessageIds, formatForwardedText, parseImapCursor, parseNativeEmailSource, parseNativeImapUidCheckpoint, selectImapUidPage, serializeNativeImapUidCheckpoint } from "../src/email/native-imap-smtp-adapter.js";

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

  it("rejects invalid, missing and oversized native attachment references", () => {
    const parsed = {
      attachments: [{ content: Buffer.alloc(10 * 1024 * 1024 + 1).toString("base64") }],
    } as unknown as Awaited<ReturnType<typeof parseNativeEmailSource>>;
    assert.throws(() => extractNativeAttachment(parsed, "-1"), /Invalid IMAP attachment reference/);
    assert.throws(() => extractNativeAttachment(parsed, "not-a-number"), /Invalid IMAP attachment reference/);
    assert.throws(() => extractNativeAttachment(parsed, "1"), /IMAP attachment was not found/);
    assert.throws(() => extractNativeAttachment(parsed, "0"), /10 MiB retrieval limit/);
  });

  it("formats forwarded messages with real line breaks instead of literal escape sequences", () => {
    const forwarded = formatForwardedText("Adding context", "sender@example.test", "Original subject", "Original body");
    assert.equal(forwarded, [
      "Adding context",
      "",
      "---------- Forwarded message ----------",
      "From: sender@example.test",
      "Subject: Original subject",
      "",
      "Original body",
    ].join("\n"));
    assert.equal(forwarded.includes("\\n"), false);
  });

  it("validates native IMAP UID cursors and accepts only positive safe integers", () => {
    assert.equal(parseImapCursor(undefined), undefined);
    assert.equal(parseImapCursor("1"), 1);
    assert.equal(parseImapCursor("4294967295"), 0xffff_ffff);
    for (const cursor of ["", "0", "-1", "1.5", "1e3", " 1", "4294967296", "9007199254740991", "x".repeat(16)]) {
      assert.throws(() => parseImapCursor(cursor), /Invalid IMAP pagination cursor/);
    }
  });
});

describe("native IMAP UID page selection", () => {
  it("pages forward from an exclusive UID checkpoint without duplicates", () => {
    const page = selectImapUidPage([44, 20, 41, 10, 43, 30, 42], 2, undefined, 40);
    assert.deepEqual(page.selected, [41, 42]);
    assert.equal(page.nextCursor, "42");
    assert.equal(page.highestUid, "42");
  });

  it("returns the highest scanned UID on the final forward page", () => {
    const page = selectImapUidPage([10, 20, 30, 41, 42, 43], 2, undefined, 42);
    assert.deepEqual(page.selected, [43]);
    assert.equal(page.nextCursor, undefined);
    assert.equal(page.highestUid, "43");
  });

  it("preserves backward pagination semantics for mailbox browsing", () => {
    const page = selectImapUidPage([1, 2, 3, 4, 5], 2, 4);
    assert.deepEqual(page.selected, [2, 3]);
    assert.equal(page.nextCursor, "2");
    assert.equal(page.highestUid, "3");
  });

  it("handles empty IMAP searches", () => {
    assert.deepEqual(selectImapUidPage(false, 20), { selected: [], nextCursor: undefined, highestUid: undefined });
  });
});

describe("native IMAP UIDVALIDITY checkpoints", () => {
  it("round-trips UIDVALIDITY and UID together", () => {
    const encoded = serializeNativeImapUidCheckpoint({ uidValidity: "987654", uid: "1200" });
    assert.deepEqual(parseNativeImapUidCheckpoint(encoded), { uidValidity: "987654", uid: "1200" });
  });

  it("accepts legacy numeric UID checkpoints during upgrade", () => {
    assert.deepEqual(parseNativeImapUidCheckpoint("42"), { uid: "42" });
    assert.deepEqual(parseNativeImapUidCheckpoint("0"), { uid: "0" });
  });

  it("rejects malformed or out-of-range UID checkpoints", () => {
    for (const value of ["-1", "4294967296", "{bad", JSON.stringify({ uid: "x", uidValidity: "1" }), JSON.stringify({ uid: "4294967296", uidValidity: "1" })]) {
      assert.throws(() => parseNativeImapUidCheckpoint(value), /Invalid IMAP UID checkpoint/);
    }
  });
});


describe("native IMAP expunge reconciliation", () => {
  it("returns only indexed UIDs absent from the live mailbox inventory", () => {
    assert.deepEqual(
      findMissingImapMessageIds(
        "INBOX",
        ["INBOX::1", "INBOX::2", "INBOX::3", "Sent::2", "INBOX::invalid", "INBOX::4294967296"],
        [1, 3, 4],
      ),
      ["INBOX::2"],
    );
  });

  it("does not let malformed inventory values hide a missing UID", () => {
    assert.deepEqual(
      findMissingImapMessageIds("Archive", ["Archive::7", "Archive::8"], [7, 0, -1, 8.5, Number.NaN, 0x1_0000_0000]),
      ["Archive::8"],
    );
  });

  it("does not match another folder or accept non-canonical UID suffixes", () => {
    assert.deepEqual(
      findMissingImapMessageIds("INBOX", [
        "INBOX-old::9",
        "INBOX::01",
        "INBOX::0",
        "INBOX::-1",
        "INBOX::9-extra",
      ], []),
      [],
    );
  });

  it("returns an empty list when no indexed messages belong to the audited folder", () => {
    assert.deepEqual(findMissingImapMessageIds("INBOX", ["Sent::1", "Archive::2"], [1, 2]), []);
  });
});


describe("native IMAP expunge reconciliation", () => {
  it("finds only indexed UIDs missing from the live folder inventory", () => {
    const missing = findMissingImapMessageIds(
      "INBOX",
      [
        "INBOX::1",
        "INBOX::2",
        "INBOX::3",
        "Sent::1",
        "INBOX::0",
        "INBOX::4294967296",
        "INBOX::not-a-uid",
      ],
      [1, 3, 3, 0, -1, 0xffff_ffff + 1],
    );
    assert.deepEqual(missing, ["INBOX::2"]);
  });

  it("does not confuse similarly prefixed folders or malformed IDs with expunged messages", () => {
    const missing = findMissingImapMessageIds(
      "INBOX",
      ["INBOX.Archive::5", "INBOX::5-extra", "INBOX::05", "INBOX::5"],
      [],
    );
    assert.deepEqual(missing, ["INBOX::5"]);
  });

  it("treats invalid inventory UIDs as unusable rather than live messages", () => {
    const missing = findMissingImapMessageIds("INBOX", ["INBOX::7"], [NaN, Infinity, -7, 0]);
    assert.deepEqual(missing, ["INBOX::7"]);
  });
});
