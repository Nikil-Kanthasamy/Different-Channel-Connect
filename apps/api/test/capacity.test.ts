import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { configuredProviderAccountMaximum, evaluateAccountCapacity, ProviderAccountCapacityError } from "../src/channels/capacity.js";

describe("ProviderAccountCapacityError", () => {
  it("provides a stable typed signal without relying on message parsing", () => {
    const error = new ProviderAccountCapacityError();
    assert.ok(error instanceof Error);
    assert.ok(error instanceof ProviderAccountCapacityError);
    assert.equal(error.name, "ProviderAccountCapacityError");
  });
});

describe("configuredProviderAccountMaximum", () => {
  it("uses the default only when the environment setting is absent", () => {
    assert.equal(configuredProviderAccountMaximum({} as NodeJS.ProcessEnv), 10);
    assert.equal(configuredProviderAccountMaximum({
      MAX_ACCOUNTS_PER_PROVIDER_PER_AGENT: "12",
    } as NodeJS.ProcessEnv), 12);
  });

  it("preserves explicitly invalid settings so capacity evaluation fails closed", () => {
    for (const value of ["", "0", "-1", "NaN", "Infinity", "10.5", "1e3", "0x10", "9007199254740992"]) {
      const configuredMaximum = configuredProviderAccountMaximum({
        MAX_ACCOUNTS_PER_PROVIDER_PER_AGENT: value,
      } as NodeJS.ProcessEnv);
      const decision = evaluateAccountCapacity({
        providerId: "gmail",
        currentCount: 0,
        requestedCount: 1,
        configuredMaximum,
      });
      assert.equal(decision?.allowed, false, `expected ${JSON.stringify(value)} to fail closed`);
      assert.equal(decision?.configuredMaximum, 0);
    }
  });
});

describe("evaluateAccountCapacity", () => {
  it("allows adding accounts up to the configured limit", () => {
    const result = evaluateAccountCapacity({
      providerId: "gmail",
      currentCount: 3,
      requestedCount: 1,
      configuredMaximum: 4,
    });
    assert.equal(result?.allowed, true);
    assert.equal(result?.remainingAfterRequest, 0);
  });

  it("rejects adding accounts beyond the configured limit", () => {
    const result = evaluateAccountCapacity({
      providerId: "outlook",
      currentCount: 4,
      requestedCount: 1,
      configuredMaximum: 4,
    });
    assert.equal(result?.allowed, false);
  });

  it("supports more than the four-account baseline by default", () => {
    const result = evaluateAccountCapacity({
      providerId: "gmail",
      currentCount: 4,
      requestedCount: 1,
    });
    assert.equal(result?.allowed, true);
    assert.equal(result?.configuredMaximum, 10);
  });


  it("applies the shared capacity policy to LinkedIn OAuth connections", () => {
    const result = evaluateAccountCapacity({
      providerId: "linkedin",
      currentCount: 9,
      requestedCount: 1,
      configuredMaximum: 10,
    });
    assert.equal(result?.allowed, true);
    assert.equal(result?.remainingAfterRequest, 0);
  });

  it("rejects invalid counts and zero-sized requests", () => {
    assert.equal(evaluateAccountCapacity({
      providerId: "gmail",
      currentCount: -1,
      requestedCount: 1,
      configuredMaximum: 10,
    })?.allowed, false);
    assert.equal(evaluateAccountCapacity({
      providerId: "gmail",
      currentCount: 0,
      requestedCount: 0,
      configuredMaximum: 10,
    })?.allowed, false);
  });


  it("fails closed for non-finite, fractional, or unsafe capacity values", () => {
    for (const configuredMaximum of [Number.POSITIVE_INFINITY, Number.NaN, 10.5, Number.MAX_SAFE_INTEGER + 1]) {
      const result = evaluateAccountCapacity({
        providerId: "gmail",
        currentCount: 0,
        requestedCount: 1,
        configuredMaximum,
      });
      assert.equal(result?.allowed, false);
      assert.equal(result?.configuredMaximum, 0);
      assert.equal(result?.remainingAfterRequest, 0);
    }
    assert.equal(evaluateAccountCapacity({
      providerId: "gmail",
      currentCount: Number.MAX_SAFE_INTEGER + 1,
      requestedCount: 1,
      configuredMaximum: 10,
    })?.allowed, false);
    assert.equal(evaluateAccountCapacity({
      providerId: "gmail",
      currentCount: 0,
      requestedCount: 1.5,
      configuredMaximum: 10,
    })?.allowed, false);
  });

  it("rejects unknown providers", () => {
    assert.equal(evaluateAccountCapacity({
      providerId: "unknown",
      currentCount: 0,
    }), undefined);
  });

  it("requires configured capacity to meet the four-account baseline", () => {
    const result = evaluateAccountCapacity({
      providerId: "whatsapp",
      currentCount: 0,
      configuredMaximum: 3,
    });
    assert.equal(result?.allowed, false);
  });
});