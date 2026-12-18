import { createHash } from "node:crypto";
import { ImapFlow } from "imapflow";
import nodemailer from "nodemailer";
import PostalMime from "postal-mime";
import type { ConnectedAccount, NormalizedMessage } from "../channels/adapter.js";
import type { EmailAddress, EmailComposeInput, EmailFolder, EmailProviderAdapter, EmailThread } from "./types.js";
import { resolvePublicMailHost } from "./native-imap-security.js";

export interface NativeImapSmtpCredentials {
  imap: { host: string; port: number; secure: boolean; username: string; password: string };
  smtp: { host: string; port: number; secure: boolean; username: string; password: string };
}

export type NativeEmailQuotaGate = (
  provider: "imap" | "smtp",
  operation: string,
  account: ConnectedAccount,
  serverHost: string,
) => Promise<void>;

type ParsedEmail = Awaited<ReturnType<typeof PostalMime.parse>>;
export async function parseNativeEmailSource(source: Uint8Array): Promise<ParsedEmail> {
  return PostalMime.parse(source, {
    attachmentEncoding: "base64",
    maxNestingDepth: 64,
    maxPartCount: 2000,
    maxHeadersSize: 512 * 1024,
  });
}

export function extractNativeAttachment(parsed: ParsedEmail, attachmentId: string) {
  const index = Number(attachmentId);
  if (!Number.isSafeInteger(index) || index < 0) throw new Error("Invalid IMAP attachment reference");
  const attachment = parsed.attachments[index];
  if (!attachment || typeof attachment.content !== "string") throw new Error("IMAP attachment was not found");
  const bytes = Buffer.from(attachment.content, "base64");
  if (bytes.byteLength > 10 * 1024 * 1024) {
    throw new Error("IMAP attachment exceeds the 10 MiB retrieval limit");
  }
  return { contentBase64: bytes.toString("base64"), byteSize: bytes.byteLength };
}
function mailboxAddress(value: { address?: string; name?: string } | undefined): EmailAddress | undefined {
  return value?.address ? { address: value.address, name: value.name || undefined } : undefined;
}
function addressList(values: Array<{ address?: string; name?: string; group?: unknown }> = []): EmailAddress[] {
  return values.flatMap((value) => value.address ? [{ address: value.address, name: value.name || undefined }] : []);
}
function threadKey(email: ParsedEmail, uid: number): string {
  const references = email.references?.trim().split(/\s+/).filter(Boolean);
  return references?.[0] ?? email.inReplyTo ?? email.messageId ?? String(uid);
}
function parseThreadId(value: string): { folder: string; key: string } {
  const split = value.indexOf("::");
  return split < 0 ? { folder: "INBOX", key: value } : { folder: value.slice(0, split), key: value.slice(split + 2) };
}
function safeHeaderValue(value: string | undefined): string | undefined {
  return value?.replace(/[\r\n\0]/g, " ").slice(0, 998);
}
function safeAttachmentName(value: string): string {
  return value.replace(/[\r\n\0\/\\]/g, "_").slice(0, 255) || "attachment";
}
function safeMimeType(value: string | undefined): string {
  return value && /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(value)
    ? value
    : "application/octet-stream";
}
export function formatForwardedText(inputText: string | undefined, senderAddress: string, subject: string, originalText: string): string {
  return [
    inputText ?? "",
    "",
    "---------- Forwarded message ----------",
    "From: " + senderAddress,
    "Subject: " + subject,
    "",
    originalText,
  ].join("\n");
}

function attachmentToBase64(content: string | ArrayBuffer | Uint8Array): string {
  if (typeof content === "string") return content;
  const bytes = content instanceof ArrayBuffer
    ? Array.from(new Uint8Array(content))
    : Array.from(content as Uint8Array);
  return Buffer.from(bytes).toString("base64");
}
export interface NativeImapUidCheckpoint {
  uidValidity?: string;
  uid: string;
}

export function parseNativeImapUidCheckpoint(value: string): NativeImapUidCheckpoint {
  try {
    const parsed = JSON.parse(value) as { uidValidity?: unknown; uid?: unknown };
    if (parsed && typeof parsed === "object" && typeof parsed.uid === "string" &&
        /^(?:0|[1-9][0-9]{0,9})$/.test(parsed.uid) && Number(parsed.uid) <= 0xffff_ffff &&
        (parsed.uidValidity === undefined || typeof parsed.uidValidity === "string")) {
      return {
        uid: parsed.uid,
        ...(typeof parsed.uidValidity === "string" && parsed.uidValidity ? { uidValidity: parsed.uidValidity } : {}),
      };
    }
  } catch {
    // Older releases stored only the numeric UID; accept that checkpoint format.
  }
  if (/^(?:0|[1-9][0-9]{0,9})$/.test(value) && Number(value) <= 0xffff_ffff) {
    return { uid: value };
  }
  throw new Error("Invalid IMAP UID checkpoint");
}

export function serializeNativeImapUidCheckpoint(checkpoint: NativeImapUidCheckpoint): string {
  return JSON.stringify(checkpoint);
}

export function findMissingImapMessageIds(folderId: string, indexedExternalIds: string[], liveUids: number[]): string[] {
  const prefix = folderId + "::";
  const live = new Set(liveUids.filter((uid) => Number.isSafeInteger(uid) && uid > 0 && uid <= 0xffff_ffff).map(String));
  return indexedExternalIds.filter((id) => {
    if (!id.startsWith(prefix)) return false;
    const uid = id.slice(prefix.length);
    return /^[1-9][0-9]{0,9}$/.test(uid) && Number(uid) <= 0xffff_ffff && !live.has(uid);
  });
}

export function parseImapCursor(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!/^[1-9][0-9]{0,15}$/.test(value)) throw new Error("Invalid IMAP pagination cursor");
  const uid = Number(value);
  if (!Number.isSafeInteger(uid) || uid > 0xffff_ffff) throw new Error("Invalid IMAP pagination cursor");
  return uid;
}
export function selectImapUidPage(
  uids: number[] | false,
  limit: number,
  beforeUid?: number,
  afterUid?: number,
): { selected: number[]; nextCursor?: string; highestUid?: string } {
  const available = Array.isArray(uids) ? [...uids].sort((a, b) => a - b) : [];
  const eligible = afterUid !== undefined
    ? available.filter((uid) => uid > afterUid)
    : beforeUid === undefined ? available : available.filter((uid) => uid < beforeUid);
  const pageLimit = Math.min(Math.max(limit, 1), 50);
  const selected = afterUid !== undefined ? eligible.slice(0, pageLimit) : eligible.slice(-pageLimit);
  return {
    selected,
    nextCursor: eligible.length > selected.length && selected.length
      ? String(afterUid !== undefined ? Math.max(...selected) : Math.min(...selected))
      : undefined,
    highestUid: selected.length ? String(Math.max(...selected)) : undefined,
  };
}

function parseMessageId(value: string): { folder: string; uid: number } {
  const split = value.indexOf("::");
  const folder = split < 0 ? "INBOX" : value.slice(0, split);
  const rawUid = split < 0 ? value : value.slice(split + 2);
  const uid = parseImapCursor(rawUid);
  if (uid === undefined) throw new Error("Invalid IMAP message reference");
  return { folder, uid };
}

export class NativeImapSmtpAdapter implements EmailProviderAdapter {
  constructor(
    private readonly resolveCredentials: (account: ConnectedAccount) => Promise<NativeImapSmtpCredentials>,
    private readonly quotaGate?: NativeEmailQuotaGate,
  ) {}

  private async withImap<T>(account: ConnectedAccount, operation: string, action: (client: ImapFlow) => Promise<T>): Promise<T> {
    const credentials = await this.resolveCredentials(account);
    await this.quotaGate?.("imap", operation, account, credentials.imap.host);
    const imapTarget = await resolvePublicMailHost(credentials.imap.host);
    const client = new ImapFlow({
      host: imapTarget.address,
      port: credentials.imap.port,
      secure: credentials.imap.secure,
      doSTARTTLS: credentials.imap.port === 143,
      auth: { user: credentials.imap.username, pass: credentials.imap.password },
      tls: { rejectUnauthorized: true, servername: credentials.imap.host },
      connectionTimeout: 30_000,
      greetingTimeout: 15_000,
      socketTimeout: 60_000,
      logger: false,
    });
    client.on("error", () => undefined);
    await client.connect();
    try {
      return await action(client);
    } finally {
      await client.logout().catch(() => undefined);
    }
  }

  private async readMessages(client: ImapFlow, folder: string, limit: number, beforeUid?: number, afterUid?: number) {
    const lock = await client.getMailboxLock(folder);
    try {
      if (afterUid === 0xffff_ffff || (beforeUid !== undefined && beforeUid <= 1)) {
        return { items: [], nextCursor: undefined as string | undefined, highestUid: undefined as string | undefined };
      }
      const uidRange = afterUid !== undefined
        ? { uid: String(afterUid + 1) + ":*" }
        : beforeUid !== undefined
          ? { uid: "1:" + String(beforeUid - 1) }
          : { all: true };
      const uids = await client.search(uidRange, { uid: true });
      if (uids === false || uids === undefined) throw new Error("IMAP UID search failed");
      if (!uids.length) return { items: [], nextCursor: undefined as string | undefined, highestUid: undefined as string | undefined };
      const uidPage = selectImapUidPage(uids, limit, beforeUid, afterUid);
      const selected = uidPage.selected;
      const nextCursor = uidPage.nextCursor;
      const metadata = await client.fetchAll(selected, {
        uid: true, envelope: true, flags: true, internalDate: true, size: true,
      }, { uid: true });
      const output: Array<{ uid: number; parsed: ParsedEmail; flags: Set<string>; date?: Date }> = [];
      let totalParsedBytes = 0;
      for (const item of metadata) {
        if (typeof item.size !== "number" || item.size > 5 * 1024 * 1024 ||
          totalParsedBytes + item.size > 20 * 1024 * 1024) continue;
        totalParsedBytes += item.size;
        const full = await client.fetchOne(item.uid, { uid: true, source: true }, { uid: true });
        if (!full || typeof full !== "object") continue;
        if (!full.source) continue;
        const parsed = await parseNativeEmailSource(full.source);
        output.push({
          uid: item.uid,
          parsed,
          flags: item.flags ?? new Set<string>(),
          date: item.internalDate
            ? (item.internalDate instanceof Date ? item.internalDate : new Date(item.internalDate))
            : undefined,
        });
      }
      return { items: output, nextCursor, highestUid: selected.length ? String(Math.max(...selected)) : undefined };
    } finally {
      lock.release();
    }
  }

  async listFolders(account: ConnectedAccount): Promise<EmailFolder[]> {
    return this.withImap(account, "folders.list", async (client) => {
      const folders = await client.list({ statusQuery: { messages: true, unseen: true } });
      return folders
        .filter((folder) => !folder.flags.has("\\Noselect"))
        .map((folder) => ({
          id: folder.path,
          name: folder.name,
          unreadCount: folder.status?.unseen,
          totalCount: folder.status?.messages,
        }));
    });
  }

  async getFolderUidCheckpoint(input: { account: ConnectedAccount; folderId: string }): Promise<string> {
    return this.withImap(input.account, "messages.checkpoint", async (client) => {
      const lock = await client.getMailboxLock(input.folderId);
      try {
        const status = await client.status(input.folderId, { uidValidity: true });
        if (!status) throw new Error("IMAP UIDVALIDITY status request failed");
        const uidValidity = String(status.uidValidity ?? "");
        const result = await client.search({ all: true }, { uid: true, returnOptions: ["MAX"] });
        if (result === false || result === undefined) throw new Error("IMAP UID checkpoint search failed");
        if (Array.isArray(result)) {
          return serializeNativeImapUidCheckpoint({ uidValidity: uidValidity, uid: String(result.reduce((maximum, uid) => Math.max(maximum, uid), 0)) });
        }
        return serializeNativeImapUidCheckpoint({ uidValidity: uidValidity, uid: String(result.max ?? 0) });
      } finally {
        lock.release();
      }
    });
  }

  async getFolderUidInventory(input: { account: ConnectedAccount; folderId: string }): Promise<{ uidValidity: string; uids: number[] }> {
    return this.withImap(input.account, "messages.inventory", async (client) => {
      const lock = await client.getMailboxLock(input.folderId);
      try {
        const status = await client.status(input.folderId, { uidValidity: true });
        if (!status) throw new Error("IMAP UIDVALIDITY inventory request failed");
        const result = await client.search({ all: true }, { uid: true });
        if (result === false || result === undefined) throw new Error("IMAP UID inventory search failed");
        return {
          uidValidity: String(status.uidValidity ?? ""),
          uids: Array.isArray(result) ? result : [],
        };
      } finally {
        lock.release();
      }
    });
  }

  async syncFolderSinceUid(input: { account: ConnectedAccount; folderId: string; afterUid: string; limit: number }): Promise<{
    items: NormalizedMessage[];
    nextCursor?: string;
    hasMore: boolean;
    resetRequired?: boolean;
  }> {
    const checkpoint = parseNativeImapUidCheckpoint(input.afterUid);
    const afterUid = Number(checkpoint.uid);
    if (!Number.isSafeInteger(afterUid) || afterUid > 0xffff_ffff) throw new Error("Invalid IMAP UID checkpoint");
    return this.withImap(input.account, "messages.delta", async (client) => {
      const status = await client.status(input.folderId, { uidValidity: true });
      if (!status) throw new Error("IMAP UIDVALIDITY status request failed");
      const currentUidValidity = String(status.uidValidity ?? "");
      if (checkpoint.uidValidity && currentUidValidity && checkpoint.uidValidity !== currentUidValidity) {
        return { items: [], nextCursor: input.afterUid, hasMore: false, resetRequired: true };
      }
      const page = await this.readMessages(client, input.folderId, input.limit, undefined, afterUid);
      const owner = input.account.address?.toLowerCase();
      const items: NormalizedMessage[] = page.items.map((item) => {
        const email = item.parsed;
        const sender = mailboxAddress(email.from && "address" in email.from ? email.from : undefined);
        const outbound = Boolean(owner && sender?.address.toLowerCase() === owner);
        const date = email.date ? new Date(email.date) : item.date;
        return {
          externalMessageId: input.folderId + "::" + item.uid,
          externalThreadId: input.folderId + "::" + threadKey(email, item.uid),
          direction: outbound ? "OUTBOUND" as const : "INBOUND" as const,
          sender: sender ? { externalId: sender.address, address: sender.address, displayName: sender.name } : undefined,
          subject: email.subject,
          textBody: email.text,
          htmlBody: email.html,
          sentAt: outbound ? date : undefined,
          receivedAt: outbound ? undefined : date,
          attachments: email.attachments.map((attachment, index) => ({
            fileName: attachment.filename || "attachment",
            mimeType: safeMimeType(attachment.mimeType),
            byteSize: typeof attachment.content === "string" ? Buffer.from(attachment.content, "base64").byteLength : 0,
            providerFileId: String(index),
          })),
          metadata: { unread: !item.flags.has("\\Seen"), messageId: email.messageId },
        };
      });
      return {
        items,
        nextCursor: serializeNativeImapUidCheckpoint({ uidValidity: currentUidValidity, uid: page.highestUid ?? checkpoint.uid }),
        hasMore: Boolean(page.nextCursor),
      };
    });
  }

  async listThreads(input: { account: ConnectedAccount; folderId?: string; query?: string; cursor?: string; limit: number }) {
    const folder = input.folderId || "INBOX";
    return this.withImap(input.account, "messages.list", async (client) => {
      const pageSize = Math.min(input.limit * 5, 50);
      const beforeUid = parseImapCursor(input.cursor);
      const page = await this.readMessages(client, folder, pageSize, beforeUid);
      const grouped = new Map<string, EmailThread>();
      for (const item of page.items) {
        const email = item.parsed;
        const key = threadKey(email, item.uid);
        const from = mailboxAddress(email.from && "address" in email.from ? email.from : undefined);
        const participants = [...(from ? [from] : []), ...addressList([...(email.to ?? []), ...(email.cc ?? [])])];
        if (input.query) {
          const query = input.query.toLowerCase();
          const searchable = [email.subject, email.text, email.from && "address" in email.from ? email.from.address : ""].join(" ").toLowerCase();
          if (!searchable.includes(query)) continue;
        }
        const existing = grouped.get(key);
        const date = email.date ? new Date(email.date) : item.date;
        if (!existing) {
          grouped.set(key, {
            externalThreadId: folder + "::" + key,
            subject: email.subject,
            participants,
            lastMessageAt: date && !Number.isNaN(date.getTime()) ? date : undefined,
            unreadCount: item.flags.has("\\Seen") ? 0 : 1,
          });
        } else {
          for (const participant of participants) {
            if (!existing.participants.some((value) => value.address.toLowerCase() === participant.address.toLowerCase())) {
              existing.participants.push(participant);
            }
          }
          if (!item.flags.has("\\Seen")) existing.unreadCount = (existing.unreadCount ?? 0) + 1;
          if (date && !Number.isNaN(date.getTime()) && (!existing.lastMessageAt || date > existing.lastMessageAt)) existing.lastMessageAt = date;
        }
      }
      return {
        items: [...grouped.values()].sort((a, b) => (b.lastMessageAt?.getTime() ?? 0) - (a.lastMessageAt?.getTime() ?? 0)).slice(0, input.limit),
        // IMAP UIDs are monotonic within a mailbox. The next page is strictly older
        // than the smallest UID fetched, avoiding duplicates across requests.
        nextCursor: page.nextCursor,
      };
    });
  }

  async listThreadMessages(input: { account: ConnectedAccount; threadId: string; cursor?: string; limit: number }) {
    const { folder, key } = parseThreadId(input.threadId);
    return this.withImap(input.account, "messages.list", async (client) => {
      const pageSize = Math.min(Math.max(input.limit, 1), 50);
      const beforeUid = parseImapCursor(input.cursor);
      const page = await this.readMessages(client, folder, pageSize, beforeUid);
      const owner = input.account.address?.toLowerCase();
      const items: NormalizedMessage[] = page.items
        .filter((item) => threadKey(item.parsed, item.uid) === key)
        .slice(-pageSize)
        .map((item) => {
          const email = item.parsed;
          const sender = mailboxAddress(email.from && "address" in email.from ? email.from : undefined);
          const outbound = Boolean(owner && sender?.address.toLowerCase() === owner);
          const attachments = email.attachments.map((attachment, index) => ({
            fileName: attachment.filename || "attachment",
            mimeType: attachment.mimeType,
            byteSize: typeof attachment.content === "string" ? Buffer.from(attachment.content, "base64").byteLength : 0,
            providerFileId: String(index),
          }));
          const date = email.date ? new Date(email.date) : item.date;
          return {
            externalMessageId: folder + "::" + item.uid,
            externalThreadId: input.threadId,
            direction: outbound ? "OUTBOUND" as const : "INBOUND" as const,
            sender: sender ? { externalId: sender.address, address: sender.address, displayName: sender.name } : undefined,
            subject: email.subject,
            textBody: email.text,
            htmlBody: email.html,
            sentAt: outbound ? date : undefined,
            receivedAt: outbound ? undefined : date,
            attachments,
            metadata: { unread: !item.flags.has("\\Seen"), messageId: email.messageId },
          };
        });
      return {
        items,
        nextCursor: page.nextCursor,
      };
    });
  }

  private async getParsedMessage(account: ConnectedAccount, messageId: string, operation = "messages.get"): Promise<ParsedEmail> {
    const { folder, uid } = parseMessageId(messageId);
    return this.withImap(account, operation, async (client) => {
      const lock = await client.getMailboxLock(folder);
      try {
        const metadata = await client.fetchOne(uid, { size: true }, { uid: true });
        if (!metadata || typeof metadata !== "object") throw new Error("IMAP message was not found");
        if (typeof metadata.size !== "number" || metadata.size > 15 * 1024 * 1024) {
          throw new Error("IMAP message size is unavailable or exceeds the 15 MiB parsing limit");
        }
        const full = await client.fetchOne(uid, { source: true }, { uid: true });
        if (!full || typeof full !== "object") throw new Error("IMAP message was not found");
        if (!full.source) throw new Error("IMAP message source is unavailable");
        return parseNativeEmailSource(full.source);
      } finally {
        lock.release();
      }
    });
  }

  async getAttachment(input: { account: ConnectedAccount; messageId: string; attachmentId: string }) {
    const parsed = await this.getParsedMessage(input.account, input.messageId, "attachments.get");
    return extractNativeAttachment(parsed, input.attachmentId);
  }

  async sendEmail(input: EmailComposeInput) {
    const credentials = await this.resolveCredentials(input.account);
    await this.quotaGate?.("smtp", "messages.send", input.account, credentials.smtp.host);
    const smtpTarget = await resolvePublicMailHost(credentials.smtp.host);
    const transporter = nodemailer.createTransport({
      host: smtpTarget.address,
      port: credentials.smtp.port,
      secure: credentials.smtp.secure,
      requireTLS: !credentials.smtp.secure,
      auth: { user: credentials.smtp.username, pass: credentials.smtp.password },
      tls: { rejectUnauthorized: true, servername: credentials.smtp.host },
      connectionTimeout: 30_000,
      greetingTimeout: 15_000,
      socketTimeout: 60_000,
    });
    try {
      const result = await transporter.sendMail({
        from: input.account.address,
        to: input.to.map((item) => item.name ? { name: item.name, address: item.address } : item.address),
        cc: input.cc?.map((item) => item.name ? { name: item.name, address: item.address } : item.address),
        bcc: input.bcc?.map((item) => item.name ? { name: item.name, address: item.address } : item.address),
        subject: input.subject,
        text: input.textBody,
        html: input.htmlBody,
        inReplyTo: safeHeaderValue(input.inReplyToHeader),
        references: safeHeaderValue(input.referencesHeader),
        messageId: "<" + createHash("sha256")
          .update(input.account.externalAccountId + "\\0" + input.idempotencyKey)
          .digest("hex") + "@different-channel-connect.local>",
        attachments: (input.attachments ?? []).map((attachment) => ({
          filename: safeAttachmentName(attachment.fileName),
          contentType: safeMimeType(attachment.mimeType),
          content: Buffer.from(attachment.contentBase64, "base64"),
        })),
      });
      return { externalMessageId: result.messageId, threadId: input.threadId };
    } finally {
      transporter.close();
    }
  }

  async reply(input: EmailComposeInput & { inReplyTo: string }) {
    const original = await this.getParsedMessage(input.account, input.inReplyTo);
    const references = [original.references, original.messageId].filter(Boolean).join(" ");
    const subject = input.subject || (original.subject?.toLowerCase().startsWith("re:") ? original.subject : "Re: " + (original.subject ?? ""));
    return this.sendEmail({
      ...input,
      subject,
      inReplyToHeader: original.messageId,
      referencesHeader: references || undefined,
    });
  }
  async replyAll(input: EmailComposeInput & { inReplyTo: string }) {
    const original = await this.getParsedMessage(input.account, input.inReplyTo);
    const owner = input.account.address?.toLowerCase();
    const sender = addressList(original.from ? [original.from] : []);
    const originalTo = addressList(original.to ?? []);
    const originalCc = addressList(original.cc ?? []);
    const isOwnMessage = Boolean(owner && sender.some((item) => item.address.toLowerCase() === owner));
    const unique = (items: EmailAddress[]) => {
      const seen = new Set<string>();
      return items.filter((item) => {
        const key = item.address.toLowerCase();
        if ((owner && key === owner) || seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    };
    const to = unique(isOwnMessage ? [...originalTo, ...originalCc] : sender);
    const cc = unique(isOwnMessage ? [] : [...originalTo, ...originalCc])
      .filter((item) => !to.some((recipient) => recipient.address.toLowerCase() === item.address.toLowerCase()));
    const references = [original.references, original.messageId].filter(Boolean).join(" ");
    return this.sendEmail({
      ...input,
      to: to.length ? to : input.to,
      cc,
      subject: input.subject || (original.subject?.toLowerCase().startsWith("re:") ? original.subject : "Re: " + (original.subject ?? "")),
      inReplyToHeader: original.messageId,
      referencesHeader: references || undefined,
    });
  }
  async forward(input: EmailComposeInput & { forwardedMessageId: string }) {
    const original = await this.getParsedMessage(input.account, input.forwardedMessageId);
    const forwardedText = formatForwardedText(
      input.textBody,
      original.from && "address" in original.from ? original.from.address ?? "" : "",
      original.subject ?? "",
      original.text ?? "",
    );
    const forwardedAttachments = original.attachments.map((attachment) => ({
      fileName: safeAttachmentName(attachment.filename || "attachment"),
      mimeType: safeMimeType(attachment.mimeType),
      contentBase64: attachmentToBase64(attachment.content),
    }));
    const combinedAttachments = [...(input.attachments ?? []), ...forwardedAttachments];
    const attachmentSizes = combinedAttachments.map((item) => Buffer.from(item.contentBase64, "base64").byteLength);
    const totalBytes = attachmentSizes.reduce((sum, size) => sum + size, 0);
    if (attachmentSizes.some((size) => size > 3 * 1024 * 1024) || totalBytes > 9 * 1024 * 1024) {
      throw new Error("Forwarded attachments exceed the native email attachment limits");
    }
    return this.sendEmail({
      ...input,
      textBody: forwardedText,
      subject: input.subject || "Fwd: " + (original.subject ?? ""),
      attachments: combinedAttachments,
    });
  }

  async markRead(input: { account: ConnectedAccount; messageIds: string[]; read: boolean }) {
    const parsed = input.messageIds.map(parseMessageId);
    await this.withImap(input.account, "messages.modify", async (client) => {
      const folders = [...new Set(parsed.map((item) => item.folder))];
      for (const folder of folders) {
        const uids = parsed.filter((item) => item.folder === folder).map((item) => item.uid);
        const lock = await client.getMailboxLock(folder);
        try {
          if (input.read) await client.messageFlagsAdd(uids, ["\\Seen"], { uid: true });
          else await client.messageFlagsRemove(uids, ["\\Seen"], { uid: true });
        } finally {
          lock.release();
        }
      }
    });
  }

  async archive(input: { account: ConnectedAccount; threadIds: string[] }) {
    const threads = input.threadIds.map((id) => parseThreadId(id));
    await this.withImap(input.account, "messages.archive", async (client) => {
      const folders = await client.list();
      const archive = folders.find((folder) => folder.specialUse === "\\Archive") ??
        folders.find((folder) => /^(archive|all mail)$/i.test(folder.name));
      if (!archive) throw new Error("No Archive or All Mail folder is available");
      for (const thread of threads) {
        const messages = await this.readMessages(client, thread.folder, 50);
        const uids = messages.items.filter((item) => threadKey(item.parsed, item.uid) === thread.key).map((item) => item.uid);
        if (!uids.length) continue;
        const lock = await client.getMailboxLock(thread.folder);
        try {
          await client.messageMove(uids, archive.path, { uid: true });
        } finally {
          lock.release();
        }
      }
    });
  }
}
