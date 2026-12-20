import assert from "node:assert/strict";
import type { PrismaClient } from "@prisma/client";
import { describe, it } from "node:test";
import {
  isWhatsAppServiceWindowOpen,
  WhatsAppCloudMessagingAdapter,
  WhatsAppServiceWindowClosedError,
  WHATSAPP_CUSTOMER_SERVICE_WINDOW_MS,
} from "../src/channels/whatsapp-messaging-adapter.js";

describe("WhatsApp customer-service window", () => {
  it("accepts an inbound message strictly inside the 24-hour window", () => {
    const now = new Date("2026-12-20T12:00:00.000Z");
    assert.equal(isWhatsAppServiceWindowOpen(new Date(now.getTime() - WHATSAPP_CUSTOMER_SERVICE_WINDOW_MS + 1), now), true);
  });

  it("fails closed at the boundary, after expiry, for missing timestamps, and for future timestamps", () => {
    const now = new Date("2026-12-20T12:00:00.000Z");
    assert.equal(isWhatsAppServiceWindowOpen(new Date(now.getTime() - WHATSAPP_CUSTOMER_SERVICE_WINDOW_MS), now), false);
    assert.equal(isWhatsAppServiceWindowOpen(new Date(now.getTime() - WHATSAPP_CUSTOMER_SERVICE_WINDOW_MS - 1), now), false);
    assert.equal(isWhatsAppServiceWindowOpen(null, now), false);
    assert.equal(isWhatsAppServiceWindowOpen(undefined, now), false);
    assert.equal(isWhatsAppServiceWindowOpen(new Date(now.getTime() + 1), now), false);
  });

  it("blocks provider I/O when the latest persisted inbound message is outside the window", async () => {
    let credentialLookups = 0;
    let providerFetches = 0;
    let query: Record<string, unknown> | undefined;
    const prisma = {
      message: {
        findFirst: async (args: Record<string, unknown>) => {
          query = args;
          return { receivedAt: new Date(Date.now() - WHATSAPP_CUSTOMER_SERVICE_WINDOW_MS - 60_000) };
        },
      },
      encryptedCredential: {
        findUnique: async () => { credentialLookups += 1; return { accessTokenCipher: null }; },
      },
    } as unknown as PrismaClient;
    const adapter = new WhatsAppCloudMessagingAdapter(
      prisma,
      {
        provider: "whatsapp",
        externalAccountId: "phone-number-a",
        capabilities: ["send_messages"],
        metadata: { channelAccountId: "channel-account-a" },
      },
      ["send_messages"],
      async () => {
        providerFetches += 1;
        return new Response(JSON.stringify({ messages: [{ id: "wamid.should-not-send" }] }), { status: 200 });
      },
    );

    await assert.rejects(
      adapter.sendMessage({
        account: {
          provider: "whatsapp",
          externalAccountId: "phone-number-a",
          capabilities: ["send_messages"],
          metadata: { channelAccountId: "channel-account-a" },
        },
        externalThreadId: "+15551234567",
        recipient: "",
        text: "free-form outside the service window",
        idempotencyKey: "whatsapp-window-test-001",
      }),
      WhatsAppServiceWindowClosedError,
    );
    assert.deepEqual(query?.where, {
      direction: "INBOUND",
      receivedAt: { not: null },
      conversation: { channelAccountId: "channel-account-a", externalThreadId: "+15551234567" },
    });
    assert.equal(credentialLookups, 0);
    assert.equal(providerFetches, 0);
  });
});
