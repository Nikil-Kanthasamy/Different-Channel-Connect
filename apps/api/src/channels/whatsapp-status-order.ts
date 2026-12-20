import { Prisma } from "@prisma/client";

function allowedEqualTimestampStatuses(incomingStatus: string): string[] {
  switch (incomingStatus.toLowerCase()) {
    case "sent":
      return ["sent", "SENT"];
    case "delivered":
      return ["sent", "SENT", "delivered", "DELIVERED"];
    case "read":
      return ["sent", "SENT", "delivered", "DELIVERED", "read", "READ"];
    case "failed":
      return ["sent", "SENT", "failed", "FAILED"];
    default:
      return [incomingStatus];
  }
}

/**
 * Meta status timestamps have second-level precision. For equal timestamps,
 * permit only known forward transitions; failed and delivered/read are
 * incomparable terminal outcomes, so the first committed terminal state wins.
 */
export function canApplyWhatsAppStatusAtSameTimestamp(
  existingStatus: unknown,
  incomingStatus: string,
): boolean {
  return typeof existingStatus === "string"
    && allowedEqualTimestampStatuses(incomingStatus).includes(existingStatus);
}

export function whatsappMessageStatusTimestampWhere(
  timestamp: Date,
  incomingStatus: string,
): Prisma.MessageWhereInput {
  return {
    OR: [
      { statusUpdatedAt: null },
      { statusUpdatedAt: { lt: timestamp } },
      {
        statusUpdatedAt: timestamp,
        providerStatus: { in: allowedEqualTimestampStatuses(incomingStatus) },
      },
    ],
  };
}

export function whatsappDeliveryStatusTimestampWhere(
  timestamp: Date,
  incomingStatus: string,
): Prisma.OutboundDeliveryWhereInput {
  return {
    OR: [
      { statusUpdatedAt: null },
      { statusUpdatedAt: { lt: timestamp } },
      {
        statusUpdatedAt: timestamp,
        status: { in: allowedEqualTimestampStatuses(incomingStatus) },
      },
    ],
  };
}
