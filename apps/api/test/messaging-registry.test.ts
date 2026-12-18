import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ConnectedAccount, ProviderAdapter } from "../src/channels/adapter.js";
import { createMessagingAdapterRegistry } from "../src/channels/messaging-registry.js";
import { UnipileMessagingAdapter } from "../src/channels/unipile-adapter.js";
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

  it("consumes provider send quota before invoking the adapter and passes recipient resource identity", async () => {
    const account: ConnectedAccount = {
      provider: "whatsapp", externalAccountId: "phone-number-1", capabilities: ["send_messages"],
      metadata: { tenantId: "tenant-1" },
    };
    let sends = 0;
    let gateArgs: unknown[] = [];
    const adapter = {
      provider: "whatsapp",
      getCapabilities: () => ["send_messages"],
      listAccounts: async () => [account],
      listConversations: async () => ({ items: [] }),
      listMessages: async () => ({ items: [] }),
      sendMessage: async () => { sends += 1; return { externalMessageId: "sent", acceptedAt: new Date() }; },
    } as unknown as ProviderAdapter;
    const registry = createMessagingAdapterRegistry({ whatsapp: () => adapter }, async (...args) => {
      gateArgs = args;
      throw new Error("quota gate stopped the send");
    });
    const resolved = registry.get("whatsapp", account, ["send_messages"]);
    assert.ok(resolved);
    await assert.rejects(resolved.sendMessage({
      account, recipient: "+15551234567", externalThreadId: "+15551234567", text: "hello", idempotencyKey: "send-key-1",
    }), /quota gate stopped the send/);
    assert.deepEqual(gateArgs, ["whatsapp", "messages.send", account, "+15551234567"]);
    assert.equal(sends, 0);
  });

  it("gates Unipile chat and message reads with their own operation keys", async () => {
    const previousDsn = process.env.UNIPILE_DSN;
    const previousToken = process.env.UNIPILE_ACCESS_TOKEN;
    process.env.UNIPILE_DSN = "api.unipile.com";
    process.env.UNIPILE_ACCESS_TOKEN = "test-key";
    const account: ConnectedAccount = {
      provider: "linkedin", externalAccountId: "unipile-account-1", capabilities: [],
    };
    const operations: Array<[string, string | undefined]> = [];
    const adapter = new UnipileMessagingAdapter("linkedin", account, [], async () =>
      new Response(JSON.stringify({ items: [] }), { status: 200 }),
    );
    const registry = createMessagingAdapterRegistry({ linkedin: () => adapter }, async (provider, operation, _account, resource) => {
      assert.equal(provider, "unipile");
      operations.push([operation, resource]);
    });
    try {
      const resolved = registry.get("linkedin", account, []);
      assert.ok(resolved);
      await resolved.listConversations({ account, limit: 10 });
      await resolved.listMessages({ account, externalThreadId: "chat-1", limit: 10 });
      assert.deepEqual(operations, [
        ["chats.list", "unipile-account-1"],
        ["messages.list", "chat-1"],
      ]);
    } finally {
      if (previousDsn === undefined) delete process.env.UNIPILE_DSN; else process.env.UNIPILE_DSN = previousDsn;
      if (previousToken === undefined) delete process.env.UNIPILE_ACCESS_TOKEN; else process.env.UNIPILE_ACCESS_TOKEN = previousToken;
    }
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
