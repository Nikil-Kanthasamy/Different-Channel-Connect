import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { describe, it } from "node:test";
import { isDuplicateProviderEventError, resolveUnipileProvider, verifyUnipileSignature } from "../src/channels/unipile-webhook.js";
import { assertUnipileAccountIdentity } from "../src/channels/unipile-routes.js";

describe("Unipile webhook signature", () => {
  it("verifies the raw-body HMAC signature", () => {
    const body = Buffer.from('{"type":"message.new","id":"evt_1"}');
    const timestamp = String(Math.floor(Date.now() / 1000));
    const secret = "unipile-test-secret";
    const digest = createHmac("sha256", secret).update(timestamp + "." + body.toString("utf8")).digest("hex");
    assert.equal(verifyUnipileSignature(body, "t=" + timestamp + ",v0=" + digest, secret), true);
  });

  it("rejects modified bodies, invalid signatures and stale timestamps", () => {
    const body = Buffer.from('{"type":"message.new","id":"evt_1"}');
    const timestamp = String(Math.floor(Date.now() / 1000));
    const secret = "unipile-test-secret";
    const digest = createHmac("sha256", secret).update(timestamp + "." + body.toString("utf8")).digest("hex");
    assert.equal(verifyUnipileSignature(Buffer.from(body.toString("utf8") + " "), "t=" + timestamp + ",v0=" + digest, secret), false);
    assert.equal(verifyUnipileSignature(body, "t=" + timestamp + ",v0=bad", secret), false);
    assert.equal(verifyUnipileSignature(body, "t=1,v0=" + digest, secret), false);
  });
});


describe("Unipile callback account identity", () => {
  it("accepts only the exact account ID requested from the provider", () => {
    assert.doesNotThrow(() => assertUnipileAccountIdentity("account-123", "account-123"));
    assert.throws(() => assertUnipileAccountIdentity("account-123", "account-456"));
    assert.throws(() => assertUnipileAccountIdentity("account-123", ""));
    assert.throws(() => assertUnipileAccountIdentity("", "account-123"));
  });
});


describe("Unipile provider mapping", () => {
  it("maps only supported provider names to persisted provider values", () => {
    assert.equal(resolveUnipileProvider("whatsapp"), "WHATSAPP");
    assert.equal(resolveUnipileProvider("INSTAGRAM"), "INSTAGRAM");
    assert.equal(resolveUnipileProvider("linkedin"), "LINKEDIN");
    assert.equal(resolveUnipileProvider("telegram"), "TELEGRAM");
    assert.equal(resolveUnipileProvider("imap"), "IMAP_SMTP");
  });

  it("rejects missing and unsupported providers instead of assigning a false provider namespace", () => {
    assert.throws(() => resolveUnipileProvider(undefined), /Unsupported or missing/);
    assert.throws(() => resolveUnipileProvider("unknown-provider"), /Unsupported or missing/);
    assert.throws(() => resolveUnipileProvider("gmail"), /Unsupported or missing/);
  });
});

describe("Unipile webhook event deduplication", () => {
  it("acknowledges only the provider-event composite unique constraint", () => {
    assert.equal(isDuplicateProviderEventError({
      code: "P2002",
      meta: { target: ["provider", "externalEventId"] },
    }), true);
    assert.equal(isDuplicateProviderEventError({
      code: "P2002",
      meta: { target: ["conversationId", "externalMessageId"] },
    }), false);
    assert.equal(isDuplicateProviderEventError({
      code: "P2002",
      meta: { target: ["email"] },
    }), false);
    assert.equal(isDuplicateProviderEventError({ code: "P2003", meta: { target: ["provider", "externalEventId"] } }), false);
    assert.equal(isDuplicateProviderEventError(new Error("database unavailable")), false);
  });
});
