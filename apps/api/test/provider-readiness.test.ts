import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isWhatsAppProviderConfigured } from "../src/provider-readiness.js";

const validEnvironment: NodeJS.ProcessEnv = {
  WHATSAPP_GRAPH_API_VERSION: "v23.0",
  META_APP_SECRET: "meta-app-secret",
  WHATSAPP_WEBHOOK_VERIFY_TOKEN: "webhook-verify-token",
  API_BASE_URL: "https://api.example.test",
};

describe("WhatsApp provider readiness", () => {
  it("requires valid Graph API version, Meta secrets, encryption, and a public HTTPS API URL", () => {
    assert.equal(isWhatsAppProviderConfigured(validEnvironment, true), true);
    assert.equal(isWhatsAppProviderConfigured({ ...validEnvironment, API_BASE_URL: "http://api.example.test" }, true), false);
    assert.equal(isWhatsAppProviderConfigured({ ...validEnvironment, API_BASE_URL: "http://localhost:4101" }, true), false);
    assert.equal(isWhatsAppProviderConfigured({ ...validEnvironment, API_BASE_URL: undefined }, true), false);
    assert.equal(isWhatsAppProviderConfigured(validEnvironment, false), false);
  });

  it("rejects missing secrets and malformed Graph API versions", () => {
    assert.equal(isWhatsAppProviderConfigured({ ...validEnvironment, META_APP_SECRET: "" }, true), false);
    assert.equal(isWhatsAppProviderConfigured({ ...validEnvironment, WHATSAPP_WEBHOOK_VERIFY_TOKEN: "  " }, true), false);
    assert.equal(isWhatsAppProviderConfigured({ ...validEnvironment, WHATSAPP_GRAPH_API_VERSION: "23.0" }, true), false);
    assert.equal(isWhatsAppProviderConfigured({ ...validEnvironment, WHATSAPP_GRAPH_API_VERSION: "v23" }, true), false);
  });
});
