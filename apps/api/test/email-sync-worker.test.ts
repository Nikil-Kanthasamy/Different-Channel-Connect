import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseEmailSyncProgress } from "../src/email/sync-worker.js";

describe("email sync checkpoint parsing", () => {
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
