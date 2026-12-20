import { PrismaClient } from "@prisma/client";
import type {
  ConnectedAccount, ListConversationsInput, ListMessagesInput, NormalizedMessage,
  ProviderAdapter, SendMessageInput,
} from "./adapter.js";
import type { Capability } from "./catalog.js";
import { decodeEncryptionKeyring, decryptSecret } from "../security/token-crypto.js";
import { sendWhatsAppMedia, sendWhatsAppText } from "./whatsapp-cloud.js";

function accessTokenFromCipher(cipher: Uint8Array | null): string {
  if (!cipher) throw new Error("WhatsApp access token is not configured for this account");
  const encrypted = JSON.parse(Buffer.from(cipher).toString("utf8"));
  return decryptSecret(encrypted, decodeEncryptionKeyring());
}

export const WHATSAPP_CUSTOMER_SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;

export class WhatsAppServiceWindowClosedError extends Error {
  constructor() {
    super("A recent inbound customer message is required for a free-form WhatsApp send");
    this.name = "WhatsAppServiceWindowClosedError";
  }
}

export function isWhatsAppServiceWindowOpen(lastInboundAt: Date | null | undefined, now = new Date()): boolean {
  if (!(lastInboundAt instanceof Date) || Number.isNaN(lastInboundAt.getTime())) return false;
  const ageMs = now.getTime() - lastInboundAt.getTime();
  return ageMs >= 0 && ageMs < WHATSAPP_CUSTOMER_SERVICE_WINDOW_MS;
}

export class WhatsAppCloudMessagingAdapter implements ProviderAdapter {
  readonly provider = "whatsapp" as const;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly account: ConnectedAccount,
    private readonly capabilities: readonly Capability[],
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  getCapabilities(): readonly Capability[] {
    return this.capabilities;
  }

  async listAccounts(): Promise<ConnectedAccount[]> {
    return [this.account];
  }

  async listConversations(input: ListConversationsInput) {
    const channelAccountId = String(input.account.metadata?.channelAccountId ?? "");
    const rows = await this.prisma.conversation.findMany({
      where: { channelAccountId },
      orderBy: { lastMessageAt: "desc" },
      take: Math.min(Math.max(input.limit, 1), 100),
      select: { externalThreadId: true, subject: true, lastMessageAt: true },
    });
    return {
      items: rows.map((row) => ({
        externalThreadId: row.externalThreadId,
        subject: row.subject ?? undefined,
        lastMessageAt: row.lastMessageAt ?? undefined,
      })),
    };
  }

  async listMessages(input: ListMessagesInput) {
    const channelAccountId = String(input.account.metadata?.channelAccountId ?? "");
    const conversation = await this.prisma.conversation.findUnique({
      where: {
        channelAccountId_externalThreadId: {
          channelAccountId,
          externalThreadId: input.externalThreadId,
        },
      },
      select: {
        messages: {
          orderBy: [{ receivedAt: "asc" }, { createdAt: "asc" }],
          take: Math.min(Math.max(input.limit, 1), 100),
          select: {
            externalMessageId: true, direction: true, senderExternalId: true, senderDisplayName: true,
            textBody: true, sentAt: true, receivedAt: true, metadata: true,
            attachments: { select: { id: true, fileName: true, mimeType: true, byteSize: true, providerFileId: true } },
          },
        },
      },
    });
    const messages: NormalizedMessage[] = (conversation?.messages ?? []).map((message) => {
      const metadata = message.metadata as {
        media?: { url?: string; mediaId?: string; fileName?: string; mimeType?: string };
      } | undefined;
      return {
      externalMessageId: message.externalMessageId,
      externalThreadId: input.externalThreadId,
      direction: message.direction,
      sender: message.senderExternalId ? {
        externalId: message.senderExternalId,
        displayName: message.senderDisplayName ?? undefined,
      } : undefined,
      textBody: message.textBody ?? undefined,
      sentAt: message.sentAt ?? undefined,
      receivedAt: message.receivedAt ?? undefined,
      attachments: [
        ...message.attachments.map((attachment) => ({
          fileName: attachment.fileName,
          mimeType: attachment.mimeType ?? undefined,
          byteSize: attachment.byteSize === null ? undefined : Number(attachment.byteSize),
          providerFileId: attachment.providerFileId ?? undefined,
          url: "/api/v1/attachments/whatsapp/" + attachment.id,
        })),
        ...(metadata?.media && (metadata.media.url || metadata.media.mediaId) ? [{
          fileName: metadata.media.fileName ?? "whatsapp-media",
          mimeType: metadata.media.mimeType,
          providerFileId: metadata.media.mediaId,
          url: metadata.media.url,
        }] : []),
      ],
      metadata: message.metadata as Record<string, unknown> | undefined,
    };
    });
    return { items: messages };
  }

  async sendMessage(input: SendMessageInput) {
    if (!input.externalThreadId) throw new Error("A WhatsApp recipient number is required");
    const channelAccountId = String(input.account.metadata?.channelAccountId ?? "");
    // Free-form text/media is only eligible while the customer-service window
    // opened by the customer's most recent inbound message is active. Derive it
    // from persisted, provider-received webhook data; never accept a client flag.
    const latestInbound = await this.prisma.message.findFirst({
      where: {
        direction: "INBOUND",
        receivedAt: { not: null },
        conversation: {
          channelAccountId,
          externalThreadId: input.externalThreadId,
        },
      },
      orderBy: [{ receivedAt: "desc" }, { createdAt: "desc" }],
      select: { receivedAt: true },
    });
    if (!isWhatsAppServiceWindowOpen(latestInbound?.receivedAt)) {
      throw new WhatsAppServiceWindowClosedError();
    }
    const credential = await this.prisma.encryptedCredential.findUnique({
      where: { channelAccountId },
      select: { accessTokenCipher: true },
    });
    const common = {
      phoneNumberId: input.account.externalAccountId,
      accessToken: accessTokenFromCipher(credential?.accessTokenCipher ?? null),
      recipient: input.externalThreadId,
      idempotencyKey: input.idempotencyKey,
      graphApiVersion: process.env.WHATSAPP_GRAPH_API_VERSION || "",
    };
    const result = input.media
      ? await sendWhatsAppMedia({ ...common, media: input.media }, this.fetcher)
      : await sendWhatsAppText({ ...common, text: input.text }, this.fetcher);
    return { externalMessageId: result.externalMessageId, acceptedAt: result.acceptedAt };
  }
}
