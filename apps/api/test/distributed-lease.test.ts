import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runWithRedisLease, type RedisLeaseClient } from "../src/email/distributed-lease.js";

class FakeRedis implements RedisLeaseClient {
  readonly values = new Map<string, string>();
  renewals = 0;
  releases = 0;
  failRenewal = false;

  async set(key: string, value: string, ...args: Array<string | number>) {
    assert.deepEqual(args.slice(-1), ["NX"]);
    if (this.values.has(key)) return null;
    this.values.set(key, value);
    return "OK";
  }

  async eval(script: string, _numberOfKeys: number, ...args: Array<string | number>) {
    const [key, owner] = args as [string, string];
    if (script.includes("PEXPIRE")) {
      this.renewals += 1;
      if (this.failRenewal || this.values.get(key) !== owner) return 0;
      return 1;
    }
    this.releases += 1;
    if (this.values.get(key) !== owner) return 0;
    this.values.delete(key);
    return 1;
  }
}

describe("Redis worker leases", () => {
  it("runs work under a lease and releases only its own lock", async () => {
    const redis = new FakeRedis();
    let ran = false;
    const acquired = await runWithRedisLease(redis, "account-1", async () => { ran = true; });
    assert.equal(acquired, true);
    assert.equal(ran, true);
    assert.equal(redis.values.size, 0);
    assert.equal(redis.releases, 1);
  });

  it("skips work when another worker owns the lease", async () => {
    const redis = new FakeRedis();
    redis.values.set("dcc:lease:account-1", "another-worker");
    let ran = false;
    const acquired = await runWithRedisLease(redis, "account-1", async () => { ran = true; });
    assert.equal(acquired, false);
    assert.equal(ran, false);
    assert.equal(redis.values.get("dcc:lease:account-1"), "another-worker");
  });

  it("renews a lease during long-running work", async () => {
    const redis = new FakeRedis();
    const acquired = await runWithRedisLease(
      redis,
      "account-2",
      () => new Promise<void>((resolve) => setTimeout(resolve, 25)),
      { ttlMs: 30, renewEveryMs: 5 },
    );
    assert.equal(acquired, true);
    assert.ok(redis.renewals >= 1);
    assert.equal(redis.values.size, 0);
  });

  it("reports lease loss and returns false after renewal fails", async () => {
    const redis = new FakeRedis();
    redis.failRenewal = true;
    let lost = false;
    const acquired = await runWithRedisLease(
      redis,
      "account-3",
      () => new Promise<void>((resolve) => setTimeout(resolve, 20)),
      { ttlMs: 30, renewEveryMs: 5, onLeaseLost: () => { lost = true; } },
    );
    assert.equal(acquired, false);
    assert.equal(lost, true);
  });

  it("keeps cancellation reliable when the lease-loss observer throws", async () => {
    const redis = new FakeRedis();
    redis.failRenewal = true;
    let receivedSignal: AbortSignal | undefined;
    const acquired = await runWithRedisLease(
      redis,
      "account-observer-error",
      async (signal) => {
        receivedSignal = signal;
        await new Promise<void>((resolve) => setTimeout(resolve, 20));
      },
      {
        ttlMs: 30,
        renewEveryMs: 5,
        onLeaseLost: () => { throw new Error("metrics observer failed"); },
      },
    );
    assert.equal(acquired, false);
    assert.equal(receivedSignal?.aborted, true);
    assert.equal(redis.values.size, 0);
    assert.equal(redis.releases, 1);
  });

  it("aborts the task signal when lease renewal loses ownership", async () => {
    const redis = new FakeRedis();
    redis.failRenewal = true;
    let receivedSignal: AbortSignal | undefined;
    const acquired = await runWithRedisLease(
      redis,
      "account-abort",
      async (signal) => {
        receivedSignal = signal;
        await new Promise<void>((resolve) => setTimeout(resolve, 20));
      },
      { ttlMs: 30, renewEveryMs: 5 },
    );
    assert.equal(acquired, false);
    assert.equal(receivedSignal?.aborted, true);
    assert.match(String(receivedSignal?.reason), /lease ownership was lost/);
  });

  it("never releases a replacement owner's lock after lease loss", async () => {
    const redis = new FakeRedis();
    let lost = false;
    const acquired = await runWithRedisLease(
      redis,
      "account-ownership",
      async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 12));
        redis.values.set("dcc:lease:account-ownership", "replacement-owner");
        await new Promise<void>((resolve) => setTimeout(resolve, 12));
      },
      { ttlMs: 30, renewEveryMs: 3, onLeaseLost: () => { lost = true; } },
    );
    assert.equal(acquired, false);
    assert.equal(lost, true);
    assert.equal(redis.values.get("dcc:lease:account-ownership"), "replacement-owner");
  });


  it("waits for an in-flight renewal before reporting lease success", async () => {
    let notifyRenewalStarted!: () => void;
    const renewalStarted = new Promise<void>((resolve) => { notifyRenewalStarted = resolve; });
    let completeRenewal!: () => void;
    const renewalResult = new Promise<void>((resolve) => { completeRenewal = resolve; });
    const redis: RedisLeaseClient = {
      async set() { return "OK"; },
      async eval(script) {
        if (script.includes("PEXPIRE")) {
          notifyRenewalStarted();
          await renewalResult;
          return 0;
        }
        return 1;
      },
    };
    let finishTask!: () => void;
    const taskFinished = new Promise<void>((resolve) => { finishTask = resolve; });
    // The production renewal timer is intentionally unref'ed; keep the test
    // process alive while this test waits for that timer to fire.
    const keepAlive = setTimeout(() => undefined, 1_000);
    let leaseLost = false;
    let settled = false;
    const running = runWithRedisLease(redis, "account-renewal-race", () => taskFinished, {
      ttlMs: 60,
      renewEveryMs: 5,
      onLeaseLost: () => { leaseLost = true; },
    }).then((result) => { settled = true; return result; });

    await renewalStarted;
    finishTask();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(settled, false);
    completeRenewal();

    assert.equal(await running, false);
    assert.equal(leaseLost, true);
    clearTimeout(keepAlive);
  });

  it("releases the lock when work throws", async () => {
    const redis = new FakeRedis();
    await assert.rejects(
      runWithRedisLease(redis, "account-4", async () => { throw new Error("worker failed"); }),
      /worker failed/,
    );
    assert.equal(redis.values.size, 0);
  });
});
