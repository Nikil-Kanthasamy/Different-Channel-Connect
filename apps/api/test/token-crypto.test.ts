import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import { decryptSecret, decodeEncryptionKey, encryptSecret } from "../src/security/token-crypto.js";

describe("provider token encryption", () => {
  it("round-trips a secret using AES-256-GCM", () => {
    const key = randomBytes(32);
    const encrypted = encryptSecret("refresh-token-secret", key, "local-key-v1");
    assert.notEqual(encrypted.ciphertext, "refresh-token-secret");
    assert.equal(decryptSecret(encrypted, key), "refresh-token-secret");
    assert.equal(encrypted.keyId, "local-key-v1");
  });

  it("rejects a modified authentication tag", () => {
    const key = randomBytes(32);
    const encrypted = encryptSecret("sensitive", key, "test-key");
    const tampered = { ...encrypted, authTag: Buffer.alloc(16).toString("base64") };
    assert.throws(() => decryptSecret(tampered, key));
  });

  it("requires exactly a 32-byte base64 key", () => {
    assert.throws(() => decodeEncryptionKey(Buffer.from("too-short").toString("base64")));
  });
});
