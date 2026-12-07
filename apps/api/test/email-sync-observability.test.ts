import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  getEmailSyncMetrics,
  recordEmailSyncAccountConsidered,
  recordEmailSyncAccountRunFailure,
  recordEmailSyncAccountSkippedByLease,
  recordEmailSyncCycleFailure,
  recordEmailSyncAccountWithoutError,
  recordEmailSyncCycleCompleted,
  recordEmailSyncCycleStarted,
} from "../src/email/email-sync-observability.js";

describe("email sync observability", () => {
  it("tracks aggregate cycle and account activity without exposing account identifiers", () => {
    const startedAt = new Date("2026-12-07T01:00:00.000Z");
    const completedAt = new Date("2026-12-07T01:01:00.000Z");
    const failedAt = new Date("2026-12-07T01:00:30.000Z");
    const cycleFailedAt = new Date("2026-12-07T01:00:45.000Z");
    const before = getEmailSyncMetrics();

    recordEmailSyncCycleStarted(startedAt);
    recordEmailSyncAccountConsidered();
    recordEmailSyncAccountWithoutError();
    recordEmailSyncAccountConsidered();
    recordEmailSyncAccountRunFailure(failedAt);
    recordEmailSyncAccountSkippedByLease();
    recordEmailSyncCycleFailure(cycleFailedAt);
    recordEmailSyncCycleCompleted(completedAt);

    const after = getEmailSyncMetrics();
    assert.equal(after.cyclesStarted, before.cyclesStarted + 1);
    assert.equal(after.cyclesCompleted, before.cyclesCompleted + 1);
    assert.equal(after.activeCycles, before.activeCycles);
    assert.equal(after.accountRunsConsidered, before.accountRunsConsidered + 2);
    assert.equal(after.accountRunsWithoutError, before.accountRunsWithoutError + 1);
    assert.equal(after.accountRunFailures, before.accountRunFailures + 1);
    assert.equal(after.accountRunsSkippedByLease, before.accountRunsSkippedByLease + 1);
    assert.equal(after.cyclesFailed, before.cyclesFailed + 1);
    assert.equal(after.lastCycleStartedAt, startedAt.toISOString());
    assert.equal(after.lastCycleCompletedAt, completedAt.toISOString());
    assert.equal(after.lastAccountFailureAt, failedAt.toISOString());
    assert.equal(after.lastCycleFailureAt, cycleFailedAt.toISOString());
    assert.equal("accountId" in after, false);
  });

  it("does not allow the active cycle gauge to become negative", () => {
    const before = getEmailSyncMetrics();
    recordEmailSyncCycleCompleted();
    assert.equal(getEmailSyncMetrics().activeCycles, Math.max(0, before.activeCycles - 1));
  });
});
