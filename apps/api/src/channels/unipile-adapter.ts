import type {
  ConnectedAccount,
  ListConversationsInput,
  ListMessagesInput,
  NormalizedMessage,
  ProviderAdapter,
  SendMessageInput,
} from "./adapter.js";
import type { Capability, ProviderId } from "./catalog.js";
import { unipileRequest } from "./unipile-client.js";

type UnipilePage<T> = {
  items?: T[];
  data?: T[];
  next_cursor?: string | null;
  cursor?: string | null;
};
type UnipileChat = {
  id: string;
  name?: string;
  subject?: string;
  last_message_at?: string;
  last_message?: { timestamp?: string; text?: string; sender_display_name?: string };
  unread_count?: number;
  user?: { id?: string; name?: string; provider_id?: string };
  participants?: Array<{ id?: string; name?: string; provider_id?: string }>;
};
type UnipileMessage = {
  id: string;
  chat_id: string;
  text?: string;
  sender_id?: string;
  sender_name?: string;
  is_sender?: boolean;
  timestamp?: string;
  created_at?: string;
  attachments?: Array<{ name?: string; filename?: string; mime_type?: string; size?: number; id?: string }>;
};

function items<T>(page: UnipilePage<T>): T[] {
  return page.items ?? page.data ?? [];
}
function date(value?: string): Date | undefined {
  if (!value) return undefined;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

export class UnipileMessagingAdapter implements ProviderAdapter {
  constructor(
    readonly provider: ProviderId,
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
    const params = new URLSearchParams({ limit: String(Math.min(Math.max(input.limit, 1), 100)) });
    if (input.cursor) params.set("cursor", input.cursor);
    const page = await unipileRequest<UnipilePage<UnipileChat>>(
      "/v2/" + encodeURIComponent(input.account.externalAccountId) + "/chats?" + params,
      {},
      this.fetcher,
    );
    return {
      items: items(page).map((chat) => {
        const participants = chat.participants ?? (chat.user ? [chat.user] : []);
        return {
          externalThreadId: chat.id,
          subject: chat.subject ?? chat.name ?? chat.last_message?.text,
          lastMessageAt: date(chat.last_message_at ?? chat.last_message?.timestamp),
          participants: participants.map((participant) => ({
            externalId: participant.provider_id ?? participant.id ?? "",
            displayName: participant.name,
          })).filter((participant) => participant.externalId),
        };
      }),
      nextCursor: page.next_cursor ?? page.cursor ?? undefined,
    };
  }

  async listMessages(input: ListMessagesInput) {
    const params = new URLSearchParams({ limit: String(Math.min(Math.max(input.limit, 1), 100)) });
    if (input.cursor) params.set("cursor", input.cursor);
    const page = await unipileRequest<UnipilePage<UnipileMessage>>(
      "/v2/" + encodeURIComponent(input.account.externalAccountId) +
      "/chats/" + encodeURIComponent(input.externalThreadId) + "/messages?" + params,
      {},
      this.fetcher,
    );
    const normalized: NormalizedMessage[] = items(page).map((message) => {
      const timestamp = date(message.timestamp ?? message.created_at);
      return {
        externalMessageId: message.id,
        externalThreadId: message.chat_id || input.externalThreadId,
        direction: message.is_sender ? "OUTBOUND" : "INBOUND",
        sender: message.sender_id ? {
          externalId: message.sender_id,
          displayName: message.sender_name,
        } : undefined,
        textBody: message.text ?? "",
        sentAt: timestamp,
        receivedAt: timestamp,
        attachments: (message.attachments ?? []).map((attachment) => ({
          fileName: attachment.filename ?? attachment.name ?? "attachment",
          mimeType: attachment.mime_type,
          byteSize: attachment.size,
          providerFileId: attachment.id,
        })),
      };
    });
    return { items: normalized, nextCursor: page.next_cursor ?? page.cursor ?? undefined };
  }

  async sendMessage(input: SendMessageInput) {
    if (!input.externalThreadId) throw new Error("A chat ID is required to send a message");
    const result = await unipileRequest<{ id?: string; message_id?: string; timestamp?: string }>(
      "/v2/" + encodeURIComponent(input.account.externalAccountId) +
      "/chats/" + encodeURIComponent(input.externalThreadId) + "/messages/send",
      {
        method: "POST",
        headers: { "Idempotency-Key": input.idempotencyKey },
        body: JSON.stringify({ text: input.text }),
      },
      this.fetcher,
    );
    return {
      externalMessageId: result.message_id ?? result.id ?? input.idempotencyKey,
      acceptedAt: date(result.timestamp) ?? new Date(),
    };
  }
}
