import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isGmailHistoryMessageNotFound, isOutlookDeltaCursorExpired, parseEmailSyncProgress } from "../src/email/sync-worker.js";

describe("email sync checkpoint parsing", () => {
  it("recognizes Gmail history and hydration 404 races only", () => {
    assert.equal(isGmailHistoryMessageNotFound(new Error("Gmail API 404: not found")), true);
    assert.equal(isGmailHistoryMessageNotFound(new Error("Gmail API 401: unauthorized")), false);
    assert.equal(isGmailHistoryMessageNotFound(new Error("network timeout")), false);
  });
  it("recognizes expired Outlook delta tokens without swallowing other Graph errors", () => {
    assert.equal(isOutlookDeltaCursorExpired(new Error("Microsoft Graph 410: sync state is invalid")), true);
    assert.equal(isOutlookDeltaCursorExpired(new Error("Microsoft Graph 401: unauthorized")), false);
    assert.equal(isOutlookDeltaCursorExpired(new Error("network timeout")), false);
  });

  it("starts with empty folder state when no checkpoint exists", () => {
    assert.deepEqual(parseEmailSyncProgress(null), { folders: {} });
  });

  it("recovers from malformed or incompatible checkpoint JSON", () => {
    assert.deepEqual(parseEmailSyncProgress("{broken"), { folders: {} });
    assert.deepEqual(parseEmailSyncProgress(JSON.stringify({ cursor: "legacy-cursor" })), { folders: {} });
  });

  it("preserves Gmail history checkpoints and continuation tokens", () => {
    const value = { folders: {}, gmailHistoryId: "123456", gmailInitialHistoryId: "122999", gmailPageToken: "opaque-page", gmailTargetHistoryId: "123999" };
    assert.deepEqual(parseEmailSyncProgress(JSON.stringify(value)), value);
  });

  it("preserves native IMAP UID baselines and forward continuation checkpoints", () => {
    const value = {
      folders: {
        INBOX: { uidBaseline: "120", nextCursor: "80" },
        SENT: { uidCursor: "900", uidNextCursor: "950" },
      },
    };
    assert.deepEqual(parseEmailSyncProgress(JSON.stringify(value)), value);
  });

  it("preserves opaque per-folder provider cursors", () => {
    const value = {
      folders: {
        INBOX: { nextCursor: "https://graph.microsoft.com/v1.0/opaque?skip=1" },
        SENT: { nextCursor: "gmail-page-token" },
        ARCHIVE: { deltaCursor: "https://graph.microsoft.com/v1.0/me/mailFolders/archive/messages/delta?$deltatoken=opaque" },
      },
    };
    assert.deepEqual(parseEmailSyncProgress(JSON.stringify(value)), value);
  });
});
