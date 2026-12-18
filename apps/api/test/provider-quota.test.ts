import { createHash, randomUUID } from "node:crypto";
import { Redis } from "ioredis";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { consumeProviderQuota, consumeProviderQuotaFailClosed, consumeProviderQuotaForGate, createProviderQuotaService, parseProviderQuotaPolicies, parseProviderQuotaMode, ProviderQuotaUnavailableError, type ProviderQuotaPolicy } from "../src/security/provider-quota.js";

const policy: ProviderQuotaPolicy = {
  provider: "gmail",
  operation: "messages.get.full",
  enabled: true,
  dimensions: [
    { scope: "application", limit: 100, windowMs: 60_000, cost: 3, bucket: "gmail-project-minute" },
    { scope: "account", limit: 20, windowMs: 60_000, cost: 3, bucket: "gmail-user-minute" },
  ],
};

describe("provider quota rollout mode", () => {
  it("defaults to enforce and rejects unknown rollout modes", () => {
    assert.equal(parseProviderQuotaMode(undefined), "enforce");
    assert.equal(parseProviderQuotaMode("shadow"), "shadow");
    assert.equal(parseProviderQuotaMode("ENFORCE"), "enforce");
    assert.throws(() => parseProviderQuotaMode("observe"), /enforce or shadow/);
  });
});

describe("provider quota policy parsing", () => {
  it("requires explicit enabled state and explicit dimensions", () => {
    const parsed = parseProviderQuotaPolicies(JSON.stringify([policy]));
    assert.deepEqual(parsed, [policy]);
  });

  it("rejects malformed configuration and unsafe implicit defaults", () => {
    assert.throws(() => parseProviderQuotaPolicies(" ".repeat(65_537)), /64 KiB/);
    for (const serialized of ["{", "{}", JSON.stringify([{ ...policy, enabled: undefined }]), JSON.stringify([{ ...policy, dimensions: [] }]), JSON.stringify([{ ...policy, dimensions: [{ scope: "account", limit: 0, windowMs: 1000 }] }]), JSON.stringify([{ ...policy, dimensions: [{ scope: "account", limit: 1, windowMs: Number.MAX_SAFE_INTEGER }] }])]) {
      assert.throws(() => parseProviderQuotaPolicies(serialized));
    }
  });

  it("allows separate operations to share a quota bucket only with identical limits and windows", () => {
    const second: ProviderQuotaPolicy = {
      provider: "gmail",
      operation: "messages.list",
      enabled: true,
      dimensions: [
        { scope: "application", limit: 100, windowMs: 60_000, cost: 5, bucket: "gmail-project-minute" },
      ],
    };
    assert.equal(parseProviderQuotaPolicies(JSON.stringify([policy, second])).length, 2);
    const conflicting = { ...second, dimensions: [{ ...second.dimensions[0], limit: 101 }] };
    assert.throws(() => parseProviderQuotaPolicies(JSON.stringify([policy, conflicting])), /inconsistent limits/);
  });

  it("rejects duplicate operation policies and unsupported scopes", () => {
    assert.throws(() => parseProviderQuotaPolicies(JSON.stringify([policy, policy])), /Duplicate/);
    assert.throws(() => parseProviderQuotaPolicies(JSON.stringify([{ ...policy, dimensions: [{ scope: "user", limit: 1, windowMs: 1000 }] }])), /scope/);
  });
});

describe("provider quota service configuration", () => {
  it("starts with no policies when the environment variable is absent", () => {
    const service = createProviderQuotaService(undefined, undefined);
    assert.equal(service.configuredPolicyCount, 0);
    assert.equal(service.requiresScope("gmail", "application"), false);
  });

  it("validates policy JSON at construction and requires Redis for enabled policies", () => {
    assert.throws(() => createProviderQuotaService(undefined, "{"), /valid JSON/);
    assert.throws(() => createProviderQuotaService(undefined, JSON.stringify([policy])), /REDIS_URL/);
  });

  it("reports enabled provider scopes so required project identity can be validated at startup", () => {
    const service = createProviderQuotaService({ async eval() { return [1, 0, 0]; } }, JSON.stringify([policy]));
    assert.equal(service.requiresScope("gmail", "application"), true);
    assert.equal(service.requiresScope("gmail", "account"), true);
    assert.equal(service.requiresScope("gmail", "tenant"), false);
    assert.equal(service.requiresScope("microsoft_graph", "application"), false);
    const graphPolicy: ProviderQuotaPolicy = {
      provider: "microsoft_graph", operation: "messages.list", enabled: true,
      dimensions: [{ scope: "application", limit: 50, windowMs: 60_000, cost: 1, bucket: "graph-app-minute" }],
    };
    const graphService = createProviderQuotaService({ async eval() { return [1, 0, 0]; } }, JSON.stringify([graphPolicy]));
    assert.equal(graphService.requiresScope("microsoft_graph", "application"), true);
  });

  it("registers explicitly disabled policies without requiring Redis", async () => {
    const service = createProviderQuotaService(undefined, JSON.stringify([{ ...policy, enabled: false }]));
    assert.equal(service.configuredPolicyCount, 0);
    assert.equal(service.requiresScope("gmail", "application"), false);
    assert.deepEqual(await service.consume("gmail", policy.operation, { application: "p", account: "a" }), { status: "disabled" });
    assert.deepEqual(await service.consume("gmail", "unlisted.operation", {}), { status: "unconfigured" });
  });
});

describe("fail-closed provider quota service errors", () => {
  it("converts Redis failures into a typed unavailable error", async () => {
    const service = createProviderQuotaService({ async eval() { throw new Error("Redis connection reset"); } }, JSON.stringify([policy]));
    await assert.rejects(
      consumeProviderQuotaFailClosed(service, "gmail", policy.operation, { application: "project", account: "mailbox" }),
      (error: unknown) => error instanceof ProviderQuotaUnavailableError,
    );
  });

  it("converts incomplete configured identities into a typed unavailable error", async () => {
    const service = createProviderQuotaService({ async eval() { return [1, 0, 0]; } }, JSON.stringify([policy]));
    await assert.rejects(
      consumeProviderQuotaFailClosed(service, "gmail", policy.operation, { application: "project" }),
      (error: unknown) => error instanceof ProviderQuotaUnavailableError,
    );
  });

  it("preserves explicit unconfigured and disabled decisions", async () => {
    const service = createProviderQuotaService(undefined, "");
    assert.deepEqual(await consumeProviderQuotaFailClosed(service, "gmail", policy.operation, {}), { status: "unconfigured" });
  });
});

describe("quota gate rollout-mode failure behavior", () => {
  it("keeps shadow mode non-blocking when Redis is unavailable", async () => {
    const service = createProviderQuotaService(
      { async eval() { throw new Error("Redis connection reset"); } },
      JSON.stringify([policy]),
      "shadow",
    );
    assert.deepEqual(
      await consumeProviderQuotaForGate(service, "gmail", policy.operation, { application: "project", account: "mailbox" }),
      { status: "shadow_unavailable" },
    );
  });

  it("keeps shadow mode non-blocking when a configured scope identity is missing", async () => {
    const service = createProviderQuotaService(
      { async eval() { throw new Error("Redis should not be called"); } },
      JSON.stringify([policy]),
      "shadow",
    );
    assert.deepEqual(
      await consumeProviderQuotaForGate(service, "gmail", policy.operation, { application: "project" }),
      { status: "shadow_unavailable" },
    );
  });

  it("fails closed in enforce mode when Redis is unavailable or identity is incomplete", async () => {
    const unavailable = createProviderQuotaService(
      { async eval() { throw new Error("Redis connection reset"); } },
      JSON.stringify([policy]),
      "enforce",
    );
    const missingIdentity = createProviderQuotaService(
      { async eval() { throw new Error("Redis should not be called"); } },
      JSON.stringify([policy]),
      "enforce",
    );
    for (const service of [unavailable, missingIdentity]) {
      await assert.rejects(
        consumeProviderQuotaForGate(service, "gmail", policy.operation,
          service === unavailable ? { application: "project", account: "mailbox" } : { application: "project" }),
        (error: unknown) => error instanceof ProviderQuotaUnavailableError,
      );
    }
  });
});

describe("Redis provider quota consumption", () => {
  it("does not enforce a guessed policy when none is configured", async () => {
    let calls = 0;
    const result = await consumeProviderQuota({
      redis: { async eval() { calls += 1; return [1, 0, 0]; } },
      policy: undefined,
      identity: {},
    });
    assert.deepEqual(result, { status: "unconfigured" });
    assert.equal(calls, 0);
  });

  it("does not call Redis when a policy is explicitly disabled", async () => {
    let calls = 0;
    const result = await consumeProviderQuota({
      redis: { async eval() { calls += 1; return [1, 0, 0]; } },
      policy: { ...policy, enabled: false },
      identity: { application: "cloud-project", account: "mailbox-id" },
    });
    assert.deepEqual(result, { status: "disabled" });
    assert.equal(calls, 0);
  });

  it("requires every configured scope identity instead of allowing a bypass", async () => {
    let calls = 0;
    const result = await consumeProviderQuota({
      redis: { async eval() { calls += 1; return [1, 0, 0]; } },
      policy,
      identity: { application: "cloud-project" },
    });
    assert.deepEqual(result, { status: "configuration_error", message: "Missing identity for account quota scope" });
    assert.equal(calls, 0);
  });

  it("consumes all scopes in one Redis script and hashes raw identities in keys", async () => {
    let captured: { script: string; numberOfKeys: number; args: Array<string | number> } | undefined;
    const result = await consumeProviderQuota({
      redis: {
        async eval(script, numberOfKeys, ...args) {
          captured = { script, numberOfKeys, args };
          return [1, 0, 0];
        },
      },
      policy,
      identity: { application: "private-cloud-project", account: "private-mailbox" },
    });
    assert.deepEqual(result, { status: "allowed" });
    assert.equal(captured?.numberOfKeys, 2);
    const redisKeys = (captured?.args ?? []).slice(0, 2).map(String);
    assert.ok(redisKeys.every((key) => key.includes("{gmail}")));
    assert.match(captured?.script ?? "", /redis.call\("TIME"\)/);
    assert.match(captured?.script ?? "", /INCRBY/);
    assert.match(captured?.script ?? "", /previous \* \(windowMs - elapsed\) \/ windowMs/);
    assert.match(captured?.script ?? "", /windowMs - elapsed - \(windowMs \* retainedFraction\)/);
    assert.match(captured?.script ?? "", /windowMs - elapsed\) \+ \(windowMs \* \(1 - retainedFraction\)\)/);
    assert.equal(captured?.args.length, 9);
    assert.ok(!captured?.args.some((arg) => arg === "private-cloud-project" || arg === "private-mailbox"));
  });

  it("returns the limiting scope and preserves the Redis retry window", async () => {
    const result = await consumeProviderQuota({
      redis: { async eval() { return [0, 2, 12_345]; } },
      policy,
      identity: { application: "project", account: "mailbox" },
    });
    assert.deepEqual(result, { status: "limited", scope: "account", retryAfterMs: 12_345 });
  });

  it("rejects malformed Redis limit indexes instead of indexing outside the policy", async () => {
    for (const response of [[0, 3, 100], [0, 1.5, 100], [0, 0, 100]]) {
      await assert.rejects(() => consumeProviderQuota({
        redis: { async eval() { return response; } },
        policy,
        identity: { application: "project", account: "mailbox" },
      }), /Invalid Redis provider quota decision/);
    }
  });

  it("counts over-limit traffic without blocking in shadow mode", { skip: !process.env.REDIS_URL }, async () => {
    const redis = new Redis(process.env.REDIS_URL!, { lazyConnect: true, maxRetriesPerRequest: 1, enableOfflineQueue: false });
    await redis.connect();
    const identity = "shadow-project-" + randomUUID();
    const shadowPolicy: ProviderQuotaPolicy = {
      provider: "gmail", operation: "shadow-test", enabled: true,
      dimensions: [{ scope: "application", limit: 2, windowMs: 60_000, cost: 1, bucket: "shadow-test" }],
    };
    try {
      const shadowService = createProviderQuotaService(redis, JSON.stringify([shadowPolicy]), "shadow");
      const decisions = await Promise.all(Array.from({ length: 5 }, () => shadowService.consume("gmail", "shadow-test", { application: identity })));
      assert.equal(shadowService.mode, "shadow");
      assert.equal(decisions.filter((decision) => decision.status === "allowed").length, 2);
      assert.equal(decisions.filter((decision) => decision.status === "shadow_limited").length, 3);
      const enforceService = createProviderQuotaService(redis, JSON.stringify([shadowPolicy]), "enforce");
      assert.equal((await enforceService.consume("gmail", "shadow-test", { application: identity })).status, "limited");
    } finally {
      await redis.quit();
    }
  });

  it("waits through the following window when prior usage blocks a full-limit request", { skip: !process.env.REDIS_URL }, async () => {
    const redis = new Redis(process.env.REDIS_URL!, { lazyConnect: true, maxRetriesPerRequest: 1, enableOfflineQueue: false });
    await redis.connect();
    const windowMs = 60_000;
    const identity = "retry-boundary-" + randomUUID();
    const digest = createHash("sha256").update(identity).digest("hex");
    const baseKey = "dcc:provider-quota:{gmail}:retry-edge:application:" + digest;
    try {
      const [seconds, microseconds] = await redis.time();
      const now = Number(seconds) * 1000 + Math.floor(Number(microseconds) / 1000);
      const currentWindowStart = Math.floor(now / windowMs) * windowMs;
      await redis.set(baseKey + ":" + String(currentWindowStart - windowMs), "1", "PX", windowMs * 2);
      const decision = await consumeProviderQuota({
        redis,
        policy: {
          provider: "gmail",
          operation: "retry-edge",
          enabled: true,
          dimensions: [{ scope: "application", limit: 10, windowMs, cost: 10, bucket: "retry-edge" }],
        },
        identity: { application: identity },
      });
      assert.equal(decision.status, "limited");
      if (decision.status === "limited") assert.ok(decision.retryAfterMs > windowMs);
    } finally {
      await redis.quit();
    }
  });

  it("uses atomic Redis counters and does not partially debit a shared budget on denial", { skip: !process.env.REDIS_URL }, async () => {
    const redis = new Redis(process.env.REDIS_URL!, { lazyConnect: true, maxRetriesPerRequest: 1, enableOfflineQueue: false });
    await redis.connect();
    const prefix = "dcc:test-provider-quota:" + randomUUID() + ":";
    try {
      const first = await consumeProviderQuota({
        redis,
        keyPrefix: prefix,
        policy: { provider: "gmail", operation: "first", enabled: true, dimensions: [
          { scope: "application", limit: 10, windowMs: 60_000, cost: 3, bucket: "project" },
          { scope: "account", limit: 3, windowMs: 60_000, cost: 3, bucket: "mailbox" },
        ] },
        identity: { application: "project-1", account: "mailbox-1" },
      });
      assert.deepEqual(first, { status: "allowed" });
      const denied = await consumeProviderQuota({
        redis,
        keyPrefix: prefix,
        policy: { provider: "gmail", operation: "second", enabled: true, dimensions: [
          { scope: "application", limit: 10, windowMs: 60_000, cost: 3, bucket: "project" },
          { scope: "account", limit: 3, windowMs: 60_000, cost: 3, bucket: "mailbox" },
        ] },
        identity: { application: "project-1", account: "mailbox-1" },
      });
      assert.equal(denied.status, "limited");
      if (denied.status === "limited") assert.equal(denied.scope, "account");
      const sharedProjectBudget = await consumeProviderQuota({
        redis,
        keyPrefix: prefix,
        policy: { provider: "gmail", operation: "third", enabled: true, dimensions: [
          { scope: "application", limit: 10, windowMs: 60_000, cost: 7, bucket: "project" },
        ] },
        identity: { application: "project-1" },
      });
      assert.deepEqual(sharedProjectBudget, { status: "allowed" });

      const concurrent = await Promise.all(Array.from({ length: 250 }, () => consumeProviderQuota({
        redis,
        keyPrefix: prefix,
        policy: { provider: "gmail", operation: "concurrent", enabled: true, dimensions: [
          { scope: "application", limit: 10, windowMs: 60_000, cost: 1, bucket: "concurrency" },
        ] },
        identity: { application: "same-project" },
      })));
      assert.equal(concurrent.filter((decision) => decision.status === "allowed").length, 10);
      assert.equal(concurrent.filter((decision) => decision.status === "limited").length, 240);
    } finally {
      await redis.quit();
    }
  });

  it("propagates Redis failures so callers can fail closed", async () => {
    await assert.rejects(() => consumeProviderQuota({
      redis: { async eval() { throw new Error("redis unavailable"); } },
      policy,
      identity: { application: "project", account: "mailbox" },
    }), /redis unavailable/);
  });
});
