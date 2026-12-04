import type { Capability, ProviderId } from "./catalog.js";

export interface ConnectedAccount {
  provider: ProviderId;
  externalAccountId: string;
  displayName?: string;
  address?: string;
  capabilities: readonly Capability[];
  metadata?: Record<string, unknown>;
}

export interface NormalizedParticipant {
  externalId: string;
  displayName?: string;
  address?: string;
}

export interface NormalizedMessage {
  externalMessageId: string;
  externalThreadId: string;
  direction: "INBOUND" | "OUTBOUND";
  sender?: NormalizedParticipant;
  subject?: string;
  textBody?: string;
  htmlBody?: string;
  sentAt?: Date;
  receivedAt?: Date;
  attachments?: Array<{
    fileName: string;
    mimeType?: string;
    byteSize?: number;
    providerFileId?: string;
    url?: string;
  }>;
  metadata?: Record<string, unknown>;
}

export interface ListConversationsInput {
  account: ConnectedAccount;
  cursor?: string;
  limit: number;
}

export interface ListMessagesInput {
  account: ConnectedAccount;
  externalThreadId: string;
  cursor?: string;
  limit: number;
}

export interface SendMessageInput {
  account: ConnectedAccount;
  externalThreadId?: string;
  recipient: string;
  text: string;
  idempotencyKey: string;
  media?: {
    type: "image" | "video" | "audio" | "document";
    url?: string;
    mediaId?: string;
    mimeType?: string;
    fileName?: string;
    caption?: string;
  };
}

export interface ProviderAdapter {
  readonly provider: ProviderId;
  getCapabilities(): readonly Capability[];
  listAccounts(): Promise<ConnectedAccount[]>;
  listConversations(input: ListConversationsInput): Promise<{
    items: Array<{ externalThreadId: string; subject?: string; lastMessageAt?: Date }>;
    nextCursor?: string;
  }>;
  listMessages(input: ListMessagesInput): Promise<{
    items: NormalizedMessage[];
    nextCursor?: string;
  }>;
  sendMessage(input: SendMessageInput): Promise<{
    externalMessageId: string;
    acceptedAt: Date;
  }>;
  verifyWebhook?(headers: Record<string, string | undefined>, rawBody: Buffer): Promise<boolean>;
  normalizeWebhook?(payload: unknown): Promise<NormalizedMessage[]>;
}
