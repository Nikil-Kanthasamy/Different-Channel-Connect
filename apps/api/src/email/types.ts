import type { ConnectedAccount, NormalizedMessage } from "../channels/adapter.js";

export interface EmailAddress {
  name?: string;
  address: string;
}

export interface EmailComposeInput {
  account: ConnectedAccount;
  to: EmailAddress[];
  cc?: EmailAddress[];
  bcc?: EmailAddress[];
  subject: string;
  textBody?: string;
  htmlBody?: string;
  replyToMessageId?: string;
  threadId?: string;
  inReplyToHeader?: string;
  referencesHeader?: string;
  attachments?: Array<{
    fileName: string;
    mimeType: string;
    contentBase64: string;
  }>;
  idempotencyKey: string;
}

export interface EmailThread {
  externalThreadId: string;
  subject?: string;
  participants: EmailAddress[];
  lastMessageAt?: Date;
  unreadCount?: number;
}

export interface EmailFolder {
  id: string;
  name: string;
  unreadCount?: number;
  totalCount?: number;
}

export interface EmailProviderAdapter {
  listFolders(account: ConnectedAccount): Promise<EmailFolder[]>;
  listThreads(input: {
    account: ConnectedAccount;
    folderId?: string;
    query?: string;
    cursor?: string;
    limit: number;
  }): Promise<{ items: EmailThread[]; nextCursor?: string }>;
  listThreadMessages(input: {
    account: ConnectedAccount;
    threadId: string;
    cursor?: string;
    limit: number;
  }): Promise<{ items: NormalizedMessage[]; nextCursor?: string }>;
  sendEmail(input: EmailComposeInput): Promise<{ externalMessageId: string; threadId?: string }>;
  reply(input: EmailComposeInput & { inReplyTo: string }): Promise<{ externalMessageId: string; threadId?: string }>;
  replyAll(input: EmailComposeInput & { inReplyTo: string }): Promise<{ externalMessageId: string; threadId?: string }>;
  forward(input: EmailComposeInput & { forwardedMessageId: string }): Promise<{ externalMessageId: string; threadId?: string }>;
  markRead(input: { account: ConnectedAccount; messageIds: string[]; read: boolean }): Promise<void>;
  archive(input: { account: ConnectedAccount; threadIds: string[] }): Promise<void>;
  getAttachment?(input: {
    account: ConnectedAccount;
    messageId: string;
    attachmentId: string;
  }): Promise<{ contentBase64: string; byteSize: number }>;
}
