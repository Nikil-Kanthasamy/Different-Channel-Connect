import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assertThreadPaginationComplete, buildSyncedAttachmentId, getEmailSyncRetryDelayMs, isGmailHistoryMessageNotFound, isOutlookDeltaCursorExpired, isEmailAuthorizationFailure, parseEmailSyncProgress, reconcileImapFolderExpunges, resetImapAccountForUidValidityChange } from "../src/email/sync-worker.js";
import { parseRetryAfterMs, ProviderRateLimitError } from "../src/email/http-response.js";

describe("email thread pagination bounds", () => {
  it("fails the sync rather than silently accepting a truncated tenth message page", () => {
    assert.doesNotThrow(() => assertThreadPaginationComplete(false));
    assert.throws(
      () => assertThreadPaginationComplete(true),
      /exceeded the 10-page message pagination limit/,
    );
  });
});

describe("provider authorization versus quota failures", () => {
  it("requires reconnect for non-quota provider 401/403 responses", () => {
    assert.equal(isEmailAuthorizationFailure(new Error("Gmail API 401: unauthorized")), true);
    assert.equal(isEmailAuthorizationFailure(new Error("Gmail API 403: insufficientPermissions")), true);
    assert.equal(isEmailAuthorizationFailure(new Error("Microsoft Graph 403: accessDenied")), true);
  });

  it("does not treat Gmail quota 403 as an authorization failure", () => {
    const error = new ProviderRateLimitError("Gmail API", null, "User rate limit exceeded", Date.now(), 403);
    assert.equal(isEmailAuthorizationFailure(error), false);
  });
});

describe("email sync retry backoff", () => {
  it("uses bounded exponential delays and caps at thirty minutes", () => {
    assert.equal(getEmailSyncRetryDelayMs(1), 60_000);
    assert.equal(getEmailSyncRetryDelayMs(2), 120_000);
    assert.equal(getEmailSyncRetryDelayMs(3), 240_000);
    assert.equal(getEmailSyncRetryDelayMs(10), 30 * 60_000);
    assert.equal(getEmailSyncRetryDelayMs(50), 30 * 60_000);
    assert.equal(getEmailSyncRetryDelayMs(1, 5 * 60_000), 5 * 60_000);
  });

  it("rejects invalid retry attempt counts", () => {
    assert.throws(() => getEmailSyncRetryDelayMs(0), /positive safe integer/);
    assert.throws(() => getEmailSyncRetryDelayMs(1.5), /positive safe integer/);
    assert.throws(() => getEmailSyncRetryDelayMs(Number.MAX_SAFE_INTEGER + 1), /positive safe integer/);
    assert.throws(() => getEmailSyncRetryDelayMs(1, -1), /non-negative finite duration/);
  });
});

describe("provider Retry-After handling", () => {
  it("bounds extreme Retry-After values so scheduled timestamps remain valid", () => {
    const now = Date.parse("2026-12-17T00:00:00.000Z");
    const maxDateMs = 8.64e15;
    const boundedDelay = parseRetryAfterMs("999999999999999999999999", now);
    assert.equal(boundedDelay, maxDateMs - now);
    assert.ok(Number.isFinite(boundedDelay));
    assert.ok(Number.isFinite(new Date(now + boundedDelay!).getTime()));
    assert.equal(parseRetryAfterMs("9".repeat(400), now), undefined);
    assert.equal(parseRetryAfterMs("120", maxDateMs + 1), undefined);
  });

  it("parses delta-seconds and HTTP-date values without shortening the provider delay", () => {
    const now = Date.parse("2026-12-17T00:00:00.000Z");
    assert.equal(parseRetryAfterMs("120", now), 120_000);
    assert.equal(parseRetryAfterMs("Thu, 17 Dec 2026 00:05:00 GMT", now), 300_000);
    assert.equal(parseRetryAfterMs("invalid", now), undefined);
    assert.equal(parseRetryAfterMs("-1", now), undefined);
    assert.equal(parseRetryAfterMs(null, now), undefined);
    const error = new ProviderRateLimitError("Gmail API", "90", "rate limit", now);
    assert.equal(error.retryAfterMs, 90_000);
    assert.match(error.message, /^Gmail API 429:/);
  });
});

describe("email sync attachment identifiers", () => {
  it("keeps duplicate filenames distinct and provider IDs stable", () => {
    const first = buildSyncedAttachmentId("message-1", { fileName: "report.pdf" }, 0);
    const second = buildSyncedAttachmentId("message-1", { fileName: "report.pdf" }, 1);
    assert.notEqual(first, second);
    assert.equal(
      buildSyncedAttachmentId("message-1", { fileName: "renamed.pdf", providerFileId: "provider-file-1" }, 0),
      buildSyncedAttachmentId("message-1", { fileName: "renamed-again.pdf", providerFileId: "provider-file-1" }, 3),
    );
  });
});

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


describe("native IMAP worker expunge reconciliation", () => {
  it("deletes only missing messages in the owning account and cleans up empty folder threads", async () => {
    const calls: Array<{ model: string; args: unknown }> = [];
    const prisma = {
      message: {
        deleteMany: async (args: unknown) => {
          calls.push({ model: "message", args });
          return { count: 1 };
        },
      },
      conversation: {
        deleteMany: async (args: unknown) => {
          calls.push({ model: "conversation", args });
          return { count: 1 };
        },
      },
    };
    const missing = await reconcileImapFolderExpunges(
      prisma as never,
      "account-A",
      "INBOX",
      ["INBOX::1", "INBOX::2", "INBOX::3", "Sent::2"],
      [1, 3, 4],
    );
    assert.deepEqual(missing, ["INBOX::2"]);
    assert.deepEqual(calls, [
      {
        model: "message",
        args: {
          where: {
            externalMessageId: { in: ["INBOX::2"] },
            conversation: { channelAccountId: "account-A" },
          },
        },
      },
      {
        model: "conversation",
        args: {
          where: {
            channelAccountId: "account-A",
            externalThreadId: { startsWith: "INBOX::" },
            messages: { none: {} },
          },
        },
      },
    ]);
  });

  it("does not issue destructive database writes when the inventory has no missing UIDs", async () => {
    let writes = 0;
    const prisma = {
      message: { deleteMany: async () => { writes += 1; return { count: 0 }; } },
      conversation: { deleteMany: async () => { writes += 1; return { count: 0 }; } },
    };
    const missing = await reconcileImapFolderExpunges(
      prisma as never,
      "account-A",
      "INBOX",
      ["INBOX::1", "INBOX::2"],
      [1, 2],
    );
    assert.deepEqual(missing, []);
    assert.equal(writes, 0);
  });
});


describe("native IMAP UIDVALIDITY reset", () => {
  it("clears only the owning account snapshot and persists fresh baselines for every folder", async () => {
    const calls: Array<{ model: string; args: unknown }> = [];
    const tx = {
      conversation: {
        deleteMany: async (args: unknown) => { calls.push({ model: "conversation", args }); return { count: 3 }; },
      },
      syncCursor: {
        upsert: async (args: unknown) => { calls.push({ model: "syncCursor", args }); return {}; },
      },
      channelAccount: {
        update: async (args: unknown) => { calls.push({ model: "channelAccount", args }); return {}; },
      },
    };
    const prisma = { $transaction: async (work: (transaction: typeof tx) => Promise<unknown>) => work(tx) };
    const requestedFolders: string[] = [];
    const progress = await resetImapAccountForUidValidityChange(
      prisma as never,
      "account-A",
      ["INBOX", "Sent"],
      async (folderId) => {
        requestedFolders.push(folderId);
        return JSON.stringify({ uidValidity: "new-" + folderId, uid: "42" });
      },
    );
    assert.deepEqual(requestedFolders, ["INBOX", "Sent"]);
    assert.deepEqual(progress, {
      folders: {
        INBOX: { uidBaseline: JSON.stringify({ uidValidity: "new-INBOX", uid: "42" }) },
        Sent: { uidBaseline: JSON.stringify({ uidValidity: "new-Sent", uid: "42" }) },
      },
    });
    assert.deepEqual(calls, [
      { model: "conversation", args: { where: { channelAccountId: "account-A" } } },
      {
        model: "syncCursor",
        args: {
          where: { channelAccountId: "account-A" },
          create: { channelAccountId: "account-A", cursor: JSON.stringify(progress) },
          update: { cursor: JSON.stringify(progress) },
        },
      },
      { model: "channelAccount", args: { where: { id: "account-A" }, data: { lastSyncAt: null } } },
    ]);
  });

  it("does not persist a partial reset when a fresh folder checkpoint cannot be read", async () => {
    let writes = 0;
    const tx = {
      conversation: { deleteMany: async () => { writes += 1; return { count: 0 }; } },
      syncCursor: { upsert: async () => { writes += 1; return {}; } },
      channelAccount: { update: async () => { writes += 1; return {}; } },
    };
    const prisma = { $transaction: async (work: (transaction: typeof tx) => Promise<unknown>) => work(tx) };
    await assert.rejects(
      resetImapAccountForUidValidityChange(prisma as never, "account-A", ["INBOX", "Sent"], async (folderId) => {
        if (folderId === "Sent") throw new Error("IMAP status unavailable");
        return JSON.stringify({ uidValidity: "new", uid: "10" });
      }),
      /IMAP status unavailable/,
    );
    assert.equal(writes, 0);
  });
});
