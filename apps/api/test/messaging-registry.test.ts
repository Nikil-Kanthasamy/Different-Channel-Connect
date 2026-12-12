import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ConnectedAccount, ProviderAdapter } from "../src/channels/adapter.js";
import { createMessagingAdapterRegistry } from "../src/channels/messaging-registry.js";
import { messagingProviderErrorResponse } from "../src/channels/messaging-routes.js";

describe("messaging adapter registry", () => {
  it("resolves a provider implementation without coupling routes to its vendor", () => {
    const account: ConnectedAccount = {
      provider: "whatsapp",
      externalAccountId: "provider-account-1",
      capabilities: ["send_messages"],
    };
    const adapter = { provider: "whatsapp" } as ProviderAdapter;
    let receivedAccount: ConnectedAccount | undefined;
    const registry = createMessagingAdapterRegistry({
      whatsapp: (resolvedAccount) => {
        receivedAccount = resolvedAccount;
        return adapter;
      },
    });

    assert.equal(registry.get("whatsapp", account, ["send_messages"]), adapter);
    assert.equal(receivedAccount, account);
  });

  it("returns no adapter when a provider connector has not been registered", () => {
    const account: ConnectedAccount = {
      provider: "instagram",
      externalAccountId: "provider-account-2",
      capabilities: [],
    };
    const registry = createMessagingAdapterRegistry({});
    assert.equal(registry.get("instagram", account, []), undefined);
  });
});

describe("messaging provider error responses", () => {
  it("never reflects provider error details to API clients", () => {
    assert.deepEqual(messagingProviderErrorResponse("conversations"), {
      status: 502,
      error: "Could not load conversations",
    });
    assert.deepEqual(messagingProviderErrorResponse("messages"), {
      status: 502,
      error: "Could not read messages",
    });
    assert.deepEqual(messagingProviderErrorResponse("send"), {
      status: 502,
      error: "Message delivery failed",
    });
  });
});
