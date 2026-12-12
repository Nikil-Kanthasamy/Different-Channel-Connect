import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { Prisma, PrismaClient, Provider } from "@prisma/client";

type UnipileEvent = {
  id?: string;
  type?: string;
  created_at?: string;
  account_id?: string;
  account_provider?: string;
  payload?: Record<string, unknown>;
};
const providerMap: Record<string, Provider> = {
  whatsapp: "WHATSAPP",
  instagram: "INSTAGRAM",
  linkedin: "LINKEDIN",
  telegram: "TELEGRAM",
  imap: "IMAP_SMTP",
};

export class InvalidUnipileWebhookSignatureError extends Error {
  constructor() {
    super("Invalid webhook signature");
    this.name = "InvalidUnipileWebhookSignatureError";
  }
}

export function unipileWebhookErrorResponse(error: unknown): { status: number; error: string } {
  if (error instanceof Error && error.name === "InvalidUnipileWebhookSignatureError") {
    return { status: 401, error: "Invalid webhook signature" };
  }
  if (error instanceof SyntaxError) {
    return { status: 400, error: "Invalid webhook payload" };
  }
  return { status: 503, error: "Webhook processing temporarily unavailable" };
}

export function isDuplicateProviderEventError(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error) || error.code !== "P2002") {
    return false;
  }
  if (!("meta" in error) || typeof error.meta !== "object" || error.meta === null || !("target" in error.meta)) {
    return false;
  }
  const target = error.meta.target;
  if (Array.isArray(target)) {
    return target.includes("provider") && target.includes("externalEventId");
  }
  return typeof target === "string" &&
    (target.includes("provider_externalEventId") || target.includes("ProviderEvent_provider_externalEventId"));
}

export function resolveUnipileProvider(value: string | undefined): Provider {
  const provider = value ? providerMap[value.toLowerCase()] : undefined;
  if (!provider) throw new Error("Unsupported or missing Unipile account provider");
  return provider;
}

export function verifyUnipileSignature(
  rawBody: Buffer,
  signatureHeader: string | undefined,
  secret = process.env.UNIPILE_WEBHOOK_SECRET,
  nowSeconds = Math.floor(Date.now() / 1000),
): boolean {
  if (!secret || !signatureHeader) return false;
  const parts = Object.fromEntries(signatureHeader.split(",").map((part) => {
    const index = part.indexOf("=");
    return index < 0 ? [part, ""] : [part.slice(0, index).trim(), part.slice(index + 1).trim()];
  }));
  const timestamp = parts.t;
  const received = parts.v0;
  if (!timestamp || !received || !/^\d+$/.test(timestamp)) return false;
  if (Math.abs(nowSeconds - Number(timestamp)) > 300) return false;
  const expected = createHmac("sha256", secret)
    .update(timestamp + "." + rawBody.toString("utf8"))
    .digest("hex");
  const a = Buffer.from(received, "hex");
  const b = Buffer.from(expected, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

function normalizeSender(provider: Provider, value: string): string {
  if (provider === "WHATSAPP") return value.replace(/\D/g, "");
  return value.trim().replace(/^@/, "").toLowerCase();
}

function toDate(value: unknown): Date | undefined {
  if (typeof value !== "string") return undefined;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}
function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export async function handleUnipileWebhook(
  prisma: PrismaClient,
  rawBody: Buffer,
  signatureHeader: string | undefined,
): Promise<{ duplicate: boolean }> {
  if (!verifyUnipileSignature(rawBody, signatureHeader)) {
    throw new InvalidUnipileWebhookSignatureError();
  }
  const event = JSON.parse(rawBody.toString("utf8")) as UnipileEvent;
  const eventType = event.type ?? "unknown";
  const accountId = event.account_id;
  const provider = resolveUnipileProvider(event.account_provider);
  const eventId = event.id ?? createHash("sha256").update(rawBody).digest("hex");
  const payload = event.payload ?? {};

  try {
    await prisma.providerEvent.create({
      data: {
        provider,
        externalEventId: eventId,
        eventType,
        payload: event as unknown as Prisma.InputJsonValue,
      },
    });
  } catch (error) {
    if (!isDuplicateProviderEventError(error)) throw error;
    const existingEvent = await prisma.providerEvent.findUnique({
      where: { provider_externalEventId: { provider, externalEventId: eventId } },
      select: { processedAt: true },
    });
    if (!existingEvent) throw error;
    if (existingEvent.processedAt) return { duplicate: true };
  }

  try {
    await prisma.$transaction(async (tx) => {
      if (!accountId) {
        await tx.providerEvent.update({
          where: { provider_externalEventId: { provider, externalEventId: eventId } },
          data: { processedAt: new Date() },
        });
        return;
      }
      const account = await tx.channelAccount.findUnique({
        where: { provider_externalAccountId: { provider, externalAccountId: accountId } },
        select: { id: true, emailAddress: true },
      });
      if (!account) {
        // Keep this receipt pending: the account may be linked after the webhook arrives.
        await tx.providerEvent.update({
          where: { provider_externalEventId: { provider, externalEventId: eventId } },
          data: { processingError: "No local account matches this Unipile account ID" },
        });
        return;
      }
      await tx.providerEvent.update({
        where: { provider_externalEventId: { provider, externalEventId: eventId } },
        data: { channelAccountId: account.id },
      });

      if (eventType === "message.new" || eventType === "email.new") {
        const emailSender = typeof payload.from_attendee === "object" && payload.from_attendee !== null
          ? asString((payload.from_attendee as Record<string, unknown>).identifier)
          : undefined;
        const senderId = emailSender ?? asString(payload.sender_id);
        const outbound = provider === "IMAP_SMTP"
          ? (account.emailAddress
            ? Boolean(senderId && senderId.toLowerCase() === account.emailAddress.toLowerCase())
            : payload.is_sender === true)
          : payload.is_sender === true;
        if (!outbound) {
          const rule = await tx.senderRule.findUnique({ where: { channelAccountId: account.id } });
          if (rule && rule.mode !== "OFF") {
            const normalizedSender = senderId ? normalizeSender(provider, senderId) : "";
            const matches = rule.senderIdentifiers.includes(normalizedSender);
            const blocked = rule.mode === "BLOCKLIST" ? matches : !matches;
            if (blocked) {
              await tx.providerEvent.update({
                where: { provider_externalEventId: { provider, externalEventId: eventId } },
                data: { processingError: "Ignored by sender security rule", processedAt: new Date() },
              });
              return;
            }
          }
        }
      }

      if (eventType === "account.add" || eventType === "account.reconnect" || eventType === "account.unlocked" || eventType === "account.status.running") {
        await tx.channelAccount.update({ where: { id: account.id }, data: { status: "CONNECTED" } });
      } else if (eventType === "account.status.disconnected") {
        await tx.channelAccount.update({ where: { id: account.id }, data: { status: "RECONNECT_REQUIRED" } });
      } else if (eventType === "account.status.errored" || eventType === "account.locked") {
        await tx.channelAccount.update({ where: { id: account.id }, data: { status: "ERROR" } });
      } else if (eventType === "account.remove") {
        await tx.channelAccount.update({ where: { id: account.id }, data: { status: "DISCONNECTED" } });
      }

      if (eventType === "message.new" || eventType === "message.update") {
        const messageId = asString(payload.id);
        const chatId = asString(payload.chat_id) ?? asString(payload.thread_id);
        if (messageId && chatId) {
          const timestamp = toDate(payload.timestamp) ?? toDate(event.created_at);
          const conversation = await tx.conversation.upsert({
            where: { channelAccountId_externalThreadId: { channelAccountId: account.id, externalThreadId: chatId } },
            create: {
              channelAccountId: account.id,
              externalThreadId: chatId,
              lastMessageAt: timestamp,
            },
            update: {
              lastMessageAt: timestamp,
            },
            select: { id: true },
          });
          const outbound = payload.is_sender === true;
          const messageData = {
            direction: outbound ? "OUTBOUND" as const : "INBOUND" as const,
            senderExternalId: asString(payload.sender_id),
            senderDisplayName: asString(payload.sender_name),
            textBody: asString(payload.text) ?? "",
            sentAt: outbound ? timestamp : undefined,
            receivedAt: outbound ? undefined : timestamp,
            metadata: {
              provider,
              edited: payload.edited === true,
              attachments: Array.isArray(payload.attachments) ? payload.attachments : [],
            } as Prisma.InputJsonValue,
          };
          await tx.message.upsert({
            where: { conversationId_externalMessageId: { conversationId: conversation.id, externalMessageId: messageId } },
            create: {
              conversationId: conversation.id,
              externalMessageId: messageId,
              ...messageData,
            },
            update: messageData,
          });
        }
      } else if (eventType === "email.new" || eventType === "email.update") {
        const messageId = asString(payload.id);
        const threadId = asString(payload.thread_id) ?? messageId;
        const fromAttendee = typeof payload.from_attendee === "object" && payload.from_attendee !== null
          ? payload.from_attendee as Record<string, unknown>
          : {};
        const fromAddress = asString(fromAttendee.identifier);
        const senderName = asString(fromAttendee.display_name);
        if (messageId && threadId) {
          const timestamp = toDate(payload.date) ?? toDate(event.created_at);
          const outbound = Boolean(fromAddress && account.emailAddress && fromAddress.toLowerCase() === account.emailAddress.toLowerCase());
          const conversation = await tx.conversation.upsert({
            where: { channelAccountId_externalThreadId: { channelAccountId: account.id, externalThreadId: threadId } },
            create: {
              channelAccountId: account.id,
              externalThreadId: threadId,
              subject: asString(payload.subject),
              lastMessageAt: timestamp,
            },
            update: {
              subject: asString(payload.subject),
              lastMessageAt: timestamp,
            },
            select: { id: true },
          });
          const messageData = {
            direction: outbound ? "OUTBOUND" as const : "INBOUND" as const,
            senderExternalId: fromAddress,
            senderDisplayName: senderName,
            subject: asString(payload.subject),
            textBody: asString(payload.body_plain) ?? "",
            htmlBody: asString(payload.body),
            sentAt: outbound ? timestamp : undefined,
            receivedAt: outbound ? undefined : timestamp,
            metadata: {
              provider,
              unread: payload.is_unread === true,
              attachments: Array.isArray(payload.attachments) ? payload.attachments : [],
            } as Prisma.InputJsonValue,
          };
          await tx.message.upsert({
            where: { conversationId_externalMessageId: { conversationId: conversation.id, externalMessageId: messageId } },
            create: {
              conversationId: conversation.id,
              externalMessageId: messageId,
              ...messageData,
            },
            update: messageData,
          });
        }
      } else if (eventType === "message.delete" || eventType === "email.delete") {
        const messageId = asString(payload.id);
        const chatId = asString(payload.chat_id) ?? (eventType === "email.delete" ? asString(payload.thread_id) : undefined);
        if (messageId && chatId) {
          const conversation = await tx.conversation.findUnique({
            where: { channelAccountId_externalThreadId: { channelAccountId: account.id, externalThreadId: chatId } },
            select: { id: true },
          });
          if (conversation) {
            await tx.message.updateMany({
              where: { conversationId: conversation.id, externalMessageId: messageId },
              data: { textBody: "[Message deleted]", metadata: { deleted: true } },
            });
          }
        }
      } else if (eventType === "chat.update") {
        const chatId = asString(payload.id);
        if (chatId) {
          await tx.conversation.upsert({
            where: { channelAccountId_externalThreadId: { channelAccountId: account.id, externalThreadId: chatId } },
            create: {
              channelAccountId: account.id,
              externalThreadId: chatId,
              subject: asString(payload.name),
              unreadCount: typeof payload.unread_count === "number" ? payload.unread_count : 0,
              lastMessageAt: toDate(payload.last_message_at),
            },
            update: {
              subject: asString(payload.name),
              unreadCount: typeof payload.unread_count === "number" ? payload.unread_count : undefined,
              lastMessageAt: toDate(payload.last_message_at),
            },
          });
        }
      }
      await tx.providerEvent.update({
        where: { provider_externalEventId: { provider, externalEventId: eventId } },
        data: { processedAt: new Date(), processingError: null },
      });
    });
    return { duplicate: false };
  } catch (error) {
    if (isDuplicateProviderEventError(error)) {
      return { duplicate: true };
    }
    // Persist a retryable failure outside the rolled-back processing transaction.
    // The processedAt guard prevents a racing successful delivery from being downgraded.
    await prisma.providerEvent.updateMany({
      where: {
        provider,
        externalEventId: eventId,
        processedAt: null,
      },
      data: { processingError: "Webhook processing failed; delivery may be retried" },
    });
    throw error;
  }
}
