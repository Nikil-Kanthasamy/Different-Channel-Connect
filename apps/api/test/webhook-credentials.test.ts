import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import { encryptSecret } from "../src/security/token-crypto.js";
import { decryptWebhookCredential } from "../src/channels/webhook-credentials.js";

function withEnvironment(values: Record<string, string | undefined>, run: () => void): void {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try { run(); }
  finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

describe("webhook credential keyring decryption", () => {
  it("decrypts webhook credentials using a retained key after active-key rotation", () => {
    const oldKey = randomBytes(32);
    const activeKey = randomBytes(32);
    const encrypted = encryptSecret("provider-token-old", oldKey, "key-v1");
    withEnvironment({
      TOKEN_ENCRYPTION_KEY: undefined,
      TOKEN_ENCRYPTION_KEYS: JSON.stringify({
        "key-v1": oldKey.toString("base64"),
        "key-v2": activeKey.toString("base64"),
      }),
      TOKEN_ENCRYPTION_KEY_ID: "key-v2",
    }, () => {
      assert.equal(decryptWebhookCredential(Buffer.from(JSON.stringify(encrypted))), "provider-token-old");
    });
  });

  it("continues to decrypt legacy single-key webhook credentials", () => {
    const key = randomBytes(32);
    const encrypted = encryptSecret("legacy-provider-token", key, "legacy-v1");
    withEnvironment({
      TOKEN_ENCRYPTION_KEYS: undefined,
      TOKEN_ENCRYPTION_KEY: key.toString("base64"),
      TOKEN_ENCRYPTION_KEY_ID: "legacy-v1",
    }, () => {
      assert.equal(decryptWebhookCredential(Buffer.from(JSON.stringify(encrypted))), "legacy-provider-token");
    });
  });

  it("fails closed when a credential references a key no longer retained", () => {
    const oldKey = randomBytes(32);
    const activeKey = randomBytes(32);
    const encrypted = encryptSecret("provider-token-old", oldKey, "key-v1");
    withEnvironment({
      TOKEN_ENCRYPTION_KEY: undefined,
      TOKEN_ENCRYPTION_KEYS: JSON.stringify({ "key-v2": activeKey.toString("base64") }),
      TOKEN_ENCRYPTION_KEY_ID: "key-v2",
    }, () => {
      assert.throws(
        () => decryptWebhookCredential(Buffer.from(JSON.stringify(encrypted))),
        /not available/,
      );
    });
  });
});
