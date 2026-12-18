import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createProviderQuotaTelemetry } from "../src/security/provider-quota-telemetry.js";

describe("provider quota telemetry", () => {
  it("stores daily outcome counters without raw account identities and refreshes retention on each write", async () => {
    const increments: Array<[string, string, number]> = [];
    const expiries: Array<[string, number]> = [];
    const telemetry = createProviderQuotaTelemetry({
      async hincrby(key, field, amount) {
        increments.push([key, field, amount]);
        return increments.filter((entry) => entry[0] === key && entry[1] === field).length;
      },
      async expire(key, seconds) { expiries.push([key, seconds]); return 1; },
    }, () => new Date("2026-12-19T00:00:00.000Z"));
    await telemetry.record("gmail", "messages.get", "allowed");
    await telemetry.record("gmail", "messages.get", "allowed");
    await telemetry.record("gmail", "messages.get", "shadow_limited");
    assert.deepEqual(increments, [
      ["dcc:provider-quota:metrics:2026-12-19:gmail:messages.get", "allowed", 1],
      ["dcc:provider-quota:metrics:2026-12-19:gmail:messages.get", "allowed", 1],
      ["dcc:provider-quota:metrics:2026-12-19:gmail:messages.get", "shadow_limited", 1],
    ]);
    assert.deepEqual(expiries, [
      ["dcc:provider-quota:metrics:2026-12-19:gmail:messages.get", 90 * 24 * 60 * 60],
      ["dcc:provider-quota:metrics:2026-12-19:gmail:messages.get", 90 * 24 * 60 * 60],
      ["dcc:provider-quota:metrics:2026-12-19:gmail:messages.get", 90 * 24 * 60 * 60],
    ]);
    assert.ok(!increments.some(([key]) => key.includes("tenant") || key.includes("account@example")));
  });

  it("retries retention after a transient expiry failure", async () => {
    let expireCalls = 0;
    const telemetry = createProviderQuotaTelemetry({
      async hincrby() { return 2; },
      async expire() {
        expireCalls += 1;
        if (expireCalls === 1) throw new Error("temporary expiry failure");
        return 1;
      },
    });
    await assert.doesNotReject(telemetry.record("gmail", "messages.get", "allowed"));
    await assert.doesNotReject(telemetry.record("gmail", "messages.get", "allowed"));
    assert.equal(expireCalls, 2);
  });

  it("does not let telemetry failures block provider traffic", async () => {
    const telemetry = createProviderQuotaTelemetry({
      async hincrby() { throw new Error("Redis metrics unavailable"); },
      async expire() { throw new Error("should not expire"); },
    });
    await assert.doesNotReject(telemetry.record("whatsapp", "messages.send", "limited"));
  });

  it("ignores malformed operation labels rather than creating high-cardinality keys", async () => {
    let writes = 0;
    const telemetry = createProviderQuotaTelemetry({
      async hincrby() { writes += 1; return 1; },
      async expire() { return 1; },
    });
    await telemetry.record("gmail", "private-account@example.test", "allowed");
    assert.equal(writes, 0);
  });
});
