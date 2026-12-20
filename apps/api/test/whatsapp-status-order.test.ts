import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  canApplyWhatsAppStatusAtSameTimestamp,
  whatsappDeliveryStatusTimestampWhere,
  whatsappMessageStatusTimestampWhere,
} from "../src/channels/whatsapp-status-order.js";

describe("WhatsApp status timestamp ordering", () => {
  it("allows only forward status transitions when provider timestamps are equal", () => {
    assert.equal(canApplyWhatsAppStatusAtSameTimestamp("sent", "delivered"), true);
    assert.equal(canApplyWhatsAppStatusAtSameTimestamp("delivered", "read"), true);
    assert.equal(canApplyWhatsAppStatusAtSameTimestamp("sent", "failed"), true);
    assert.equal(canApplyWhatsAppStatusAtSameTimestamp("delivered", "sent"), false);
    assert.equal(canApplyWhatsAppStatusAtSameTimestamp("read", "delivered"), false);
    assert.equal(canApplyWhatsAppStatusAtSameTimestamp("failed", "delivered"), false);
    assert.equal(canApplyWhatsAppStatusAtSameTimestamp("delivered", "failed"), false);
    assert.equal(canApplyWhatsAppStatusAtSameTimestamp("read", "failed"), false);
    assert.equal(canApplyWhatsAppStatusAtSameTimestamp("delivered", "delivered"), true);
  });

  it("uses strict timestamp ordering plus a status-aware equal-time predicate for messages", () => {
    const timestamp = new Date("2026-10-09T09:00:00.000Z");
    assert.deepEqual(whatsappMessageStatusTimestampWhere(timestamp, "read"), {
      OR: [
        { statusUpdatedAt: null },
        { statusUpdatedAt: { lt: timestamp } },
        {
          statusUpdatedAt: timestamp,
          providerStatus: { in: ["sent", "SENT", "delivered", "DELIVERED", "read", "READ"] },
        },
      ],
    });
  });

  it("uses the same status-aware predicate for outbound deliveries", () => {
    const timestamp = new Date("2026-10-09T09:00:00.000Z");
    assert.deepEqual(whatsappDeliveryStatusTimestampWhere(timestamp, "failed"), {
      OR: [
        { statusUpdatedAt: null },
        { statusUpdatedAt: { lt: timestamp } },
        { statusUpdatedAt: timestamp, status: { in: ["sent", "SENT", "failed", "FAILED"] } },
      ],
    });
  });
});
