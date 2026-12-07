import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  configureRedisEmailSyncTelemetry,
  getEmailSyncMetrics,
  getEmailSyncMetricsSnapshot,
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


  it("aggregates cumulative counters across API instances through Redis", async () => {
    const values: Record<string, string> = {};
    configureRedisEmailSyncTelemetry({
      async hincrby(_key, field, increment) {
        values[field] = String(Number(values[field] ?? 0) + increment);
        return Number(values[field]);
      },
      async eval(_script, _numberOfKeys, key, field, value) {
        assert.equal(key, "dcc:metrics:email-sync:v1");
        if (!values[field] || values[field] < value) values[field] = value;
        return 1;
      },
      async hgetall() { return { ...values }; },
    });

    const startedAt = new Date("2026-12-07T02:00:00.000Z");
    recordEmailSyncCycleStarted(new Date("2026-12-07T02:00:02.000Z"));
    recordEmailSyncCycleStarted(startedAt);
    recordEmailSyncAccountConsidered();
    recordEmailSyncAccountRunFailure(startedAt);
    recordEmailSyncCycleCompleted(startedAt);
    recordEmailSyncCycleCompleted(startedAt);
    await new Promise<void>((resolve) => setImmediate(resolve));

    const snapshot = await getEmailSyncMetricsSnapshot();
    assert.equal(snapshot.telemetryScope, "redis_shared");
    assert.equal(snapshot.cyclesStarted, 2);
    assert.equal(snapshot.cyclesCompleted, 2);
    assert.equal(snapshot.accountRunsConsidered, 1);
    assert.equal(snapshot.accountRunFailures, 1);
    assert.equal(snapshot.lastCycleStartedAt, "2026-12-07T02:00:02.000Z");
    assert.equal(snapshot.activeCycles, getEmailSyncMetrics().activeCycles);
    configureRedisEmailSyncTelemetry(undefined);
  });

  it("falls back to local counters when shared telemetry cannot be read", async () => {
    configureRedisEmailSyncTelemetry({
      async hincrby() { throw new Error("redis unavailable"); },
      async eval() { throw new Error("redis unavailable"); },
      async hgetall() { throw new Error("redis unavailable"); },
    });
    const snapshot = await getEmailSyncMetricsSnapshot();
    assert.equal(snapshot.telemetryScope, "process_local");
    assert.ok(snapshot.telemetryWriteFailures >= 1);
    configureRedisEmailSyncTelemetry(undefined);
  });


  it("contains synchronous Redis client exceptions without throwing into the worker", async () => {
    configureRedisEmailSyncTelemetry({
      hincrby() { throw new Error("synchronous redis failure"); },
      eval() { throw new Error("synchronous redis failure"); },
      async hgetall() { return {}; },
    });
    assert.doesNotThrow(() => recordEmailSyncAccountConsidered());
    await new Promise<void>((resolve) => setImmediate(resolve));
    const snapshot = await getEmailSyncMetricsSnapshot();
    assert.equal(snapshot.telemetryScope, "redis_shared");
    assert.ok(snapshot.telemetryWriteFailures >= 1);
    configureRedisEmailSyncTelemetry(undefined);
  });

  it("does not allow the active cycle gauge to become negative", () => {
    const before = getEmailSyncMetrics();
    recordEmailSyncCycleCompleted();
    assert.equal(getEmailSyncMetrics().activeCycles, Math.max(0, before.activeCycles - 1));
  });
});
