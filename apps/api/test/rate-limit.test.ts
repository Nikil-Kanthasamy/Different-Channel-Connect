import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { FixedWindowRateLimiter } from "../src/security/rate-limit.js";

describe("FixedWindowRateLimiter", () => {
  it("allows requests up to the limit and rejects the next request", () => {
    const limiter = new FixedWindowRateLimiter(60_000, 2);
    assert.equal(limiter.consume("client", 1_000).allowed, true);
    assert.equal(limiter.consume("client", 2_000).remaining, 0);
    const blocked = limiter.consume("client", 3_000);
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.retryAfterSeconds, 58);
  });

  it("resets a bucket after the window expires", () => {
    const limiter = new FixedWindowRateLimiter(1_000, 1);
    assert.equal(limiter.consume("client", 1_000).allowed, true);
    assert.equal(limiter.consume("client", 1_500).allowed, false);
    assert.equal(limiter.consume("client", 2_000).allowed, true);
  });

  it("isolates different clients", () => {
    const limiter = new FixedWindowRateLimiter(1_000, 1);
    assert.equal(limiter.consume("one", 1_000).allowed, true);
    assert.equal(limiter.consume("two", 1_000).allowed, true);
  });

  it("does not evict active buckets when the bounded key store is full", () => {
    const limiter = new FixedWindowRateLimiter(60_000, 1, 2);
    assert.equal(limiter.consume("one", 1_000).allowed, true);
    assert.equal(limiter.consume("two", 1_000).allowed, true);

    const unknown = limiter.consume("three", 1_001);
    assert.equal(unknown.allowed, false);
    assert.equal(unknown.retryAfterSeconds, 60);

    // Existing clients retain their counters; a full store cannot reset quotas.
    assert.equal(limiter.consume("one", 1_002).allowed, false);
    assert.equal(limiter.consume("two", 1_002).allowed, false);

    // A new client can enter once expired buckets have been pruned.
    assert.equal(limiter.consume("three", 61_000).allowed, true);
  });
});
