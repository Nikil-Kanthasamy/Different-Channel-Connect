import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createSessionToken, hashPassword, verifyPassword, verifyPasswordOrDummy } from "../src/security/auth.js";

describe("authentication primitives", () => {
  it("hashes passwords and verifies only the correct password", async () => {
    const encoded = await hashPassword("a-long-test-password-123");
    assert.notEqual(encoded, "a-long-test-password-123");
    assert.equal(await verifyPassword("a-long-test-password-123", encoded), true);
    assert.equal(await verifyPassword("incorrect-password-456", encoded), false);
    assert.equal(await verifyPassword("anything", "invalid"), false);
    assert.equal(await verifyPassword("anything", "scrypt$"), false);
    assert.equal(await verifyPassword("anything", "scrypt$c2FsdA$aGFzaA"), false);
    assert.equal(await verifyPassword("anything", encoded + "$extra"), false);
  });

  it("rejects weak passwords", async () => {
    await assert.rejects(() => hashPassword("short"));
  });

  it("creates random bearer tokens and stores only a digest", () => {
    const first = createSessionToken();
    const second = createSessionToken();
    assert.notEqual(first.token, second.token);
    assert.notEqual(first.token, first.tokenHash);
    assert.ok(first.expiresAt.getTime() > Date.now());
    assert.equal(first.tokenHash.length, 64);
  });
});


describe("login credential verification", () => {
  it("performs dummy verification for unknown users and rejects both unknown and incorrect credentials", async () => {
    const realHash = await hashPassword("a-long-test-password-123");
    assert.equal(await verifyPasswordOrDummy("wrong-password-456", realHash), false);
    assert.equal(await verifyPasswordOrDummy("wrong-password-456", undefined), false);
    assert.equal(await verifyPasswordOrDummy("a-long-test-password-123", realHash), true);
  });
});
