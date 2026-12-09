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

  it("requires canonical padded base64 for encryption keys", () => {
    assert.throws(() => decodeEncryptionKey(Buffer.from("too-short").toString("base64")));
    assert.throws(() => decodeEncryptionKey("!" + randomBytes(32).toString("base64").slice(1)));
    assert.throws(() => decodeEncryptionKey(randomBytes(32).toString("base64").replace(/=+$/, "")));
  });

  it("rejects malformed IV, authentication tag, ciphertext, and key IDs before decryption", () => {
    const key = randomBytes(32);
    const encrypted = encryptSecret("sensitive", key, "test-key");
    assert.throws(() => decryptSecret({ ...encrypted, iv: "not base64!" }, key), /base64/);
    assert.throws(() => decryptSecret({ ...encrypted, iv: Buffer.alloc(11).toString("base64") }, key), /length/);
    assert.throws(() => decryptSecret({ ...encrypted, authTag: Buffer.alloc(15).toString("base64") }, key), /length/);
    assert.throws(() => decryptSecret({ ...encrypted, ciphertext: "%%%invalid%%%" }, key), /base64/);
    assert.throws(() => decryptSecret({ ...encrypted, keyId: "" }, key), /format/);
    assert.throws(() => decryptSecret({ ...encrypted, keyId: "x".repeat(129) }, key), /format/);
  });
});
