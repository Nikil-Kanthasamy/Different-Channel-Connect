import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import { decryptSecret, decodeActiveEncryptionKey, decodeEncryptionKey, decodeEncryptionKeyring, encryptSecret, isEncryptionKeyringConfigured } from "../src/security/token-crypto.js";

describe("provider token encryption", () => {
  it("round-trips a secret using AES-256-GCM", () => {
    const key = randomBytes(32);
    const encrypted = encryptSecret("refresh-token-secret", key, "local-key-v1");
    assert.notEqual(encrypted.ciphertext, "refresh-token-secret");
    assert.equal(decryptSecret(encrypted, key), "refresh-token-secret");
    assert.equal(encrypted.keyId, "local-key-v1");
  });

  it("selects the active key for encryption and decrypts with retained key IDs", () => {
    const oldKey = randomBytes(32);
    const activeKey = randomBytes(32);
    const oldPayload = encryptSecret("old credential", oldKey, "key-v1");
    const env = {
      TOKEN_ENCRYPTION_KEYS: JSON.stringify({
        "key-v1": oldKey.toString("base64"),
        "key-v2": activeKey.toString("base64"),
      }),
      TOKEN_ENCRYPTION_KEY_ID: "key-v2",
    };
    const keyring = decodeEncryptionKeyring(env);
    assert.equal(decryptSecret(oldPayload, keyring), "old credential");
    assert.deepEqual(decodeActiveEncryptionKey(env), activeKey);
    const newPayload = encryptSecret("new credential", decodeActiveEncryptionKey(env), env.TOKEN_ENCRYPTION_KEY_ID);
    assert.equal(newPayload.keyId, "key-v2");
    assert.equal(decryptSecret(newPayload, keyring), "new credential");
    assert.throws(() => decryptSecret(oldPayload, new Map([["key-v2", activeKey]])), /not available/);
  });

  it("preserves legacy single-key deployments and payload identifiers", () => {
    const legacyKey = randomBytes(32);
    const legacyEnv = {
      TOKEN_ENCRYPTION_KEY: legacyKey.toString("base64"),
      TOKEN_ENCRYPTION_KEY_ID: "legacy-v1",
    };
    const payload = encryptSecret("legacy credential", legacyKey, "legacy-v1");
    assert.equal(decryptSecret(payload, decodeEncryptionKeyring(legacyEnv)), "legacy credential");
    assert.deepEqual(decodeActiveEncryptionKey(legacyEnv), legacyKey);
  });

  it("reports encryption readiness only for valid legacy or keyring configuration", () => {
    const key = randomBytes(32).toString("base64");
    assert.equal(isEncryptionKeyringConfigured({} as NodeJS.ProcessEnv), false);
    assert.equal(isEncryptionKeyringConfigured({
      TOKEN_ENCRYPTION_KEY: key,
    } as NodeJS.ProcessEnv), true);
    assert.equal(isEncryptionKeyringConfigured({
      TOKEN_ENCRYPTION_KEYS: JSON.stringify({ v1: key }),
      TOKEN_ENCRYPTION_KEY_ID: "v1",
    } as NodeJS.ProcessEnv), true);
    assert.equal(isEncryptionKeyringConfigured({
      TOKEN_ENCRYPTION_KEYS: "",
      TOKEN_ENCRYPTION_KEY_ID: "v1",
    } as NodeJS.ProcessEnv), false);
    assert.equal(isEncryptionKeyringConfigured({
      TOKEN_ENCRYPTION_KEYS: JSON.stringify({ v1: key }),
      TOKEN_ENCRYPTION_KEY_ID: "missing",
    } as NodeJS.ProcessEnv), false);
    assert.equal(isEncryptionKeyringConfigured({
      TOKEN_ENCRYPTION_KEYS: JSON.stringify({ v1: key }),
    } as NodeJS.ProcessEnv), false);
    assert.equal(isEncryptionKeyringConfigured({
      TOKEN_ENCRYPTION_KEY: "not-base64",
    } as NodeJS.ProcessEnv), false);
    assert.equal(isEncryptionKeyringConfigured({
      TOKEN_ENCRYPTION_KEYS: JSON.stringify({ v1: "not-base64" }),
      TOKEN_ENCRYPTION_KEY_ID: "v1",
    } as NodeJS.ProcessEnv), false);
    // A malformed keyring must not silently fall back to a valid legacy key.
    assert.equal(isEncryptionKeyringConfigured({
      TOKEN_ENCRYPTION_KEY: key,
      TOKEN_ENCRYPTION_KEYS: "",
      TOKEN_ENCRYPTION_KEY_ID: "v1",
    } as NodeJS.ProcessEnv), false);
  });

  it("rejects invalid or ambiguous keyring configuration", () => {
    const key = randomBytes(32).toString("base64");
    assert.throws(() => decodeEncryptionKeyring({ TOKEN_ENCRYPTION_KEYS: "" }), /must not be empty/);
    assert.throws(() => decodeEncryptionKeyring({
      TOKEN_ENCRYPTION_KEY: key, TOKEN_ENCRYPTION_KEY_ID: "",
    }), /key ID/);
    assert.throws(() => decodeEncryptionKeyring({ TOKEN_ENCRYPTION_KEYS: "[]" }), /JSON object/);
    assert.throws(() => decodeEncryptionKeyring({
      TOKEN_ENCRYPTION_KEYS: JSON.stringify({ "bad key": key }), TOKEN_ENCRYPTION_KEY_ID: "bad key",
    }), /key ID/);
    assert.throws(() => decodeEncryptionKeyring({ TOKEN_ENCRYPTION_KEYS: "{}", TOKEN_ENCRYPTION_KEY_ID: "v1" }), /between 1 and 20/);
    assert.throws(() => decodeEncryptionKeyring({
      TOKEN_ENCRYPTION_KEYS: JSON.stringify({ v1: key }), TOKEN_ENCRYPTION_KEY_ID: "missing",
    }), /must identify/);
    assert.throws(() => decodeEncryptionKeyring({
      TOKEN_ENCRYPTION_KEYS: JSON.stringify({ v1: "invalid" }), TOKEN_ENCRYPTION_KEY_ID: "v1",
    }), /base64/);
    assert.throws(() => decodeEncryptionKeyring({
      TOKEN_ENCRYPTION_KEYS: JSON.stringify({ ["x".repeat(129)]: key }), TOKEN_ENCRYPTION_KEY_ID: "v1",
    }), /key ID/);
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
    assert.throws(() => decryptSecret({ ...encrypted, keyId: "" }, key), /key ID/);
    assert.throws(() => decryptSecret({ ...encrypted, keyId: "x".repeat(129) }, key), /key ID/);
  });
});
