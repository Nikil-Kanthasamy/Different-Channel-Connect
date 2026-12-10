import { PrismaClient } from "@prisma/client";
import type {
  ConnectedAccount, ListConversationsInput, ListMessagesInput, NormalizedMessage,
  ProviderAdapter, SendMessageInput,
} from "./adapter.js";
import type { Capability } from "./catalog.js";
import { decodeEncryptionKeyring, decryptSecret } from "../security/token-crypto.js";
import { sendInstagramText } from "./instagram-cloud.js";

function accessTokenFromCipher(cipher: Uint8Array | null): string {
  if (!cipher) throw new Error("Instagram access token is not configured for this account");
  const encrypted = JSON.parse(Buffer.from(cipher).toString("utf8"));
  return decryptSecret(encrypted, decodeEncryptionKeyring());
}

export class InstagramMessagingAdapter implements ProviderAdapter {
  readonly provider = "instagram" as const;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly account: ConnectedAccount,
    private readonly capabilities: readonly Capability[],
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  getCapabilities(): readonly Capability[] { return this.capabilities; }
  async listAccounts(): Promise<ConnectedAccount[]> { return [this.account]; }

  async listConversations(input: ListConversationsInput) {
    const channelAccountId = String(input.account.metadata?.channelAccountId ?? "");
    const rows = await this.prisma.conversation.findMany({
      where: { channelAccountId },
      orderBy: { lastMessageAt: "desc" },
      take: Math.min(Math.max(input.limit, 1), 100),
      select: { externalThreadId: true, subject: true, lastMessageAt: true },
    });
    return { items: rows.map((row) => ({
      externalThreadId: row.externalThreadId, subject: row.subject ?? undefined, lastMessageAt: row.lastMessageAt ?? undefined,
    })) };
  }

  async listMessages(input: ListMessagesInput) {
    const channelAccountId = String(input.account.metadata?.channelAccountId ?? "");
    const conversation = await this.prisma.conversation.findUnique({
      where: { channelAccountId_externalThreadId: { channelAccountId, externalThreadId: input.externalThreadId } },
      select: { messages: {
        orderBy: [{ receivedAt: "asc" }, { createdAt: "asc" }],
        take: Math.min(Math.max(input.limit, 1), 100),
        select: { externalMessageId: true, direction: true, senderExternalId: true, senderDisplayName: true, textBody: true, sentAt: true, receivedAt: true, metadata: true, attachments: { select: { fileName: true, mimeType: true, byteSize: true, providerFileId: true, id: true } } },
      } },
    });
    const items: NormalizedMessage[] = (conversation?.messages ?? []).map((message) => ({
      externalMessageId: message.externalMessageId,
      externalThreadId: input.externalThreadId,
      direction: message.direction,
      sender: message.senderExternalId ? { externalId: message.senderExternalId, displayName: message.senderDisplayName ?? undefined } : undefined,
      textBody: message.textBody ?? undefined,
      sentAt: message.sentAt ?? undefined,
      receivedAt: message.receivedAt ?? undefined,
      metadata: message.metadata && typeof message.metadata === "object" && !Array.isArray(message.metadata)
        ? message.metadata as Record<string, unknown> : undefined,
      attachments: message.attachments.map((attachment) => ({
        fileName: attachment.fileName,
        mimeType: attachment.mimeType ?? undefined,
        byteSize: attachment.byteSize === null ? undefined : Number(attachment.byteSize),
        providerFileId: attachment.providerFileId ?? undefined,
        url: "/api/v1/attachments/instagram/" + attachment.id,
      })),
    }));
    return { items };
  }

  async sendMessage(input: SendMessageInput) {
    if (!input.externalThreadId) throw new Error("An Instagram recipient ID is required");
    if (input.media) throw new Error("Instagram media sending is not enabled yet");
    const channelAccountId = String(input.account.metadata?.channelAccountId ?? "");
    const conversation = await this.prisma.conversation.findUnique({
      where: { channelAccountId_externalThreadId: { channelAccountId, externalThreadId: input.externalThreadId } },
      select: { messages: {
        where: { direction: "INBOUND" },
        orderBy: { receivedAt: "desc" },
        take: 1,
        select: { receivedAt: true },
      } },
    });
    const lastInboundAt = conversation?.messages[0]?.receivedAt;
    if (!lastInboundAt || Date.now() - lastInboundAt.getTime() > 24 * 60 * 60 * 1000) {
      throw new Error("Instagram replies are limited to the 24-hour messaging window after the customer's last message");
    }
    const credential = await this.prisma.encryptedCredential.findUnique({
      where: { channelAccountId }, select: { accessTokenCipher: true },
    });
    const result = await sendInstagramText({
      instagramUserId: input.account.externalAccountId,
      accessToken: accessTokenFromCipher(credential?.accessTokenCipher ?? null),
      recipientId: input.externalThreadId,
      text: input.text,
      graphApiVersion: process.env.INSTAGRAM_GRAPH_API_VERSION || "",
    }, this.fetcher);
    return { externalMessageId: result.externalMessageId, acceptedAt: result.acceptedAt };
  }
}
