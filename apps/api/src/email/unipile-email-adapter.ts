import type { ConnectedAccount, NormalizedMessage } from "../channels/adapter.js";
import { ProviderRateLimitError, readProviderErrorDetail } from "./http-response.js";
import { unipileApiKey, unipileOrigin, unipileRequest } from "../channels/unipile-client.js";
import type {
  EmailAddress,
  EmailComposeInput,
  EmailFolder,
  EmailProviderAdapter,
  EmailThread,
} from "./types.js";

export type UnipileEmailQuotaGate = (operation: string, account: ConnectedAccount) => Promise<void>;

function unipileEmailQuotaOperation(path: string, method = "GET"): string {
  const pathname = path.split("?")[0] ?? path;
  const verb = method.toUpperCase();
  if (/^\/v2\/[^/]+\/folders$/.test(pathname) && verb === "GET") return "folders.list";
  if (/^\/v2\/[^/]+\/folders\/[^/]+\/emails$/.test(pathname) && verb === "GET") return "emails.list";
  if (/^\/v2\/[^/]+\/emails\/send$/.test(pathname) && verb === "POST") return "emails.send";
  if (/^\/v2\/[^/]+\/emails\/[^/]+\/(?:read|unread|modify)$/.test(pathname) && verb === "POST") return "emails.modify";
  if (/^\/v2\/[^/]+\/emails\/[^/]+$/.test(pathname) && verb === "GET") return "emails.get";
  throw new Error("Unmapped Unipile email quota operation");
}

type Page<T> = { items?: T[]; data?: T[]; next_cursor?: string | null; cursor?: string | null };
type UnipileFolder = { id: string; name?: string; role?: string; unread_count?: number; total_count?: number };
type UnipileEmail = {
  id: string;
  thread_id?: string;
  subject?: string;
  date?: string;
  from_attendee?: { display_name?: string; identifier?: string };
  to_attendees?: Array<{ display_name?: string; identifier?: string }>;
  cc_attendees?: Array<{ display_name?: string; identifier?: string }>;
  body?: string;
  body_plain?: string;
  is_unread?: boolean;
  has_attachments?: boolean;
  attachments?: Array<{ id?: string; name?: string; mime?: string; size?: number }>;
  headers?: Array<{ name: string; value: string }>;
};
function rows<T>(page: Page<T>): T[] { return page.items ?? page.data ?? []; }
function parseDate(value?: string): Date | undefined {
  if (!value) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
}
function addresses(items: Array<{ display_name?: string; identifier?: string }> = []): EmailAddress[] {
  return items.flatMap((item) => item.identifier
    ? [{ address: item.identifier, name: item.display_name }]
    : []);
}
function header(email: UnipileEmail, name: string): string | undefined {
  return email.headers?.find((item) => item.name.toLowerCase() === name.toLowerCase())?.value;
}

export class UnipileEmailAdapter implements EmailProviderAdapter {
  constructor(
    private readonly fetcher: typeof fetch = fetch,
    private readonly quotaGate?: UnipileEmailQuotaGate,
  ) {}

  private async request<T>(account: ConnectedAccount, path: string, init: RequestInit = {}) {
    await this.quotaGate?.(unipileEmailQuotaOperation(path, init.method), account);
    return unipileRequest<T>(path, init, this.fetcher);
  }
  private folderEmailsPath(account: ConnectedAccount, folderId: string, query: URLSearchParams) {
    return "/v2/" + encodeURIComponent(account.externalAccountId) +
      "/folders/" + encodeURIComponent(folderId) + "/emails?" + query;
  }

  async listFolders(account: ConnectedAccount): Promise<EmailFolder[]> {
    const page = await this.request<Page<UnipileFolder>>(account,
      "/v2/" + encodeURIComponent(account.externalAccountId) + "/folders?limit=100",
    );
    return rows(page).map((folder) => ({
      id: folder.id,
      name: folder.role ?? folder.name ?? folder.id,
      unreadCount: folder.unread_count,
      totalCount: folder.total_count,
    }));
  }

  async listThreads(input: {
    account: ConnectedAccount; folderId?: string; query?: string; cursor?: string; limit: number;
  }) {
    const folderId = input.folderId || "INBOX";
    const params = new URLSearchParams({ limit: String(Math.min(Math.max(input.limit, 1), 100)) });
    if (input.cursor) params.set("cursor", input.cursor);
    if (input.query) params.set("search", input.query);
    const page = await this.request<Page<UnipileEmail>>(input.account, this.folderEmailsPath(input.account, folderId, params));
    const grouped = new Map<string, EmailThread>();
    for (const email of rows(page)) {
      const threadId = email.thread_id ?? email.id;
      const existing = grouped.get(threadId);
      const from = addresses(email.from_attendee ? [email.from_attendee] : [])[0];
      const recipients = addresses([...(email.to_attendees ?? []), ...(email.cc_attendees ?? [])]);
      if (!existing) {
        grouped.set(threadId, {
          externalThreadId: folderId + "::" + threadId,
          subject: email.subject,
          participants: [...(from ? [from] : []), ...recipients],
          lastMessageAt: parseDate(email.date),
          unreadCount: email.is_unread ? 1 : 0,
        });
      } else {
        if (from && !existing.participants.some((item) => item.address === from.address)) existing.participants.push(from);
        if (email.is_unread) existing.unreadCount = (existing.unreadCount ?? 0) + 1;
        const date = parseDate(email.date);
        if (date && (!existing.lastMessageAt || date > existing.lastMessageAt)) existing.lastMessageAt = date;
      }
    }
    return { items: [...grouped.values()], nextCursor: page.next_cursor ?? page.cursor ?? undefined };
  }

  async listThreadMessages(input: {
    account: ConnectedAccount; threadId: string; cursor?: string; limit: number;
  }) {
    const parts = input.threadId.split("::");
    const folderId = parts[0] ?? "INBOX";
    const threadParts = parts.slice(1);
    const threadId = threadParts.length ? threadParts.join("::") : folderId;
    const selectedFolder = threadParts.length ? folderId : "INBOX";
    const params = new URLSearchParams({
      limit: String(Math.min(Math.max(input.limit, 1), 100)),
      thread_id: threadId,
    });
    if (input.cursor) params.set("cursor", input.cursor);
    const page = await this.request<Page<UnipileEmail>>(
      input.account,
      this.folderEmailsPath(input.account, selectedFolder, params),
    );
    const owner = input.account.address?.toLowerCase();
    const items: NormalizedMessage[] = rows(page).map((email) => {
      const sender = addresses(email.from_attendee ? [email.from_attendee] : [])[0];
      const outbound = Boolean(owner && sender?.address.toLowerCase() === owner);
      return {
        externalMessageId: email.id,
        externalThreadId: email.thread_id ?? input.threadId,
        direction: outbound ? "OUTBOUND" : "INBOUND",
        sender: sender ? { externalId: sender.address, address: sender.address, displayName: sender.name } : undefined,
        subject: email.subject,
        textBody: email.body_plain ?? "",
        htmlBody: email.body,
        sentAt: outbound ? parseDate(email.date) : undefined,
        receivedAt: outbound ? undefined : parseDate(email.date),
        attachments: (email.attachments ?? []).map((attachment) => ({
          fileName: attachment.name ?? "attachment",
          mimeType: attachment.mime ?? "application/octet-stream",
          byteSize: attachment.size,
          providerFileId: attachment.id,
        })),
        metadata: { unread: email.is_unread, hasAttachments: email.has_attachments },
      };
    });
    return { items, nextCursor: page.next_cursor ?? page.cursor ?? undefined };
  }

  async getAttachment(input: { account: ConnectedAccount; messageId: string; attachmentId: string }) {
    await this.quotaGate?.("attachments.get", input.account);
    const url = unipileOrigin() + "/v2/" + encodeURIComponent(input.account.externalAccountId) +
      "/emails/" + encodeURIComponent(input.messageId) +
      "/attachments/" + encodeURIComponent(input.attachmentId);
    const response = await this.fetcher(url, {
      headers: { "X-API-KEY": unipileApiKey(), Accept: "application/octet-stream, application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      const detail = await readProviderErrorDetail(response);
      if (response.status === 429) throw new ProviderRateLimitError("Unipile", response.headers.get("retry-after"), detail);
      throw new Error("Unipile API " + response.status + ": " + detail);
    }
    const maxResponseBytes = 10 * 1024 * 1024;
    const declaredLength = Number(response.headers.get("content-length"));
    if (Number.isFinite(declaredLength) && declaredLength > maxResponseBytes) {
      await response.body?.cancel();
      throw new Error("Unipile attachment exceeds the 10 MiB retrieval limit");
    }
    if (!response.body) throw new Error("Unipile returned an empty attachment response");
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let byteSize = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        byteSize += value.byteLength;
        if (byteSize > maxResponseBytes) {
          await reader.cancel();
          throw new Error("Unipile attachment exceeds the 10 MiB retrieval limit");
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const bytes = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
    return { contentBase64: bytes.toString("base64"), byteSize };
  }

  async sendEmail(input: EmailComposeInput) {
    const result = await this.send(input);
    return result;
  }

  private async send(input: EmailComposeInput, replyToProviderId?: string) {
    const payload = {
      to: input.to.map((item) => ({ email: item.address, display_name: item.name })),
      cc: (input.cc ?? []).map((item) => ({ email: item.address, display_name: item.name })),
      bcc: (input.bcc ?? []).map((item) => ({ email: item.address, display_name: item.name })),
      subject: input.subject,
      plain_text: input.textBody,
      html: input.htmlBody,
      reply_to_provider_id: replyToProviderId,
      attachments: (input.attachments ?? []).map((item) => ({
        filename: item.fileName,
        content_type: item.mimeType,
        content: item.contentBase64,
      })),
    };
    let body: BodyInit = JSON.stringify(payload);
    if (input.attachments?.length) {
      const form = new FormData();
      const appendRecipients = (field: "to" | "cc" | "bcc", recipients: EmailAddress[]) => {
        recipients.forEach((recipient, index) => {
          form.append(field + "[" + index + "][email]", recipient.address);
          if (recipient.name) form.append(field + "[" + index + "][display_name]", recipient.name);
        });
      };
      appendRecipients("to", input.to);
      appendRecipients("cc", input.cc ?? []);
      appendRecipients("bcc", input.bcc ?? []);
      if (input.subject) form.append("subject", input.subject);
      if (input.textBody) form.append("plain_text", input.textBody);
      if (input.htmlBody) form.append("html", input.htmlBody);
      if (replyToProviderId) form.append("reply_to_provider_id", replyToProviderId);
      input.attachments.forEach((attachment, index) => {
        const bytes = Uint8Array.from(Buffer.from(attachment.contentBase64, "base64"));
        form.append(
          "attachments[" + index + "]",
          new Blob([bytes], { type: attachment.mimeType || "application/octet-stream" }),
          attachment.fileName,
        );
      });
      body = form;
    }
    const result = await this.request<{ id?: string; thread_id?: string; date?: string }>(
      input.account,
      "/v2/" + encodeURIComponent(input.account.externalAccountId) + "/emails/send",
      {
        method: "POST",
        headers: { "Idempotency-Key": input.idempotencyKey },
        body,
      },
    );
    // A successful HTTP response without a provider message ID is ambiguous:
    // the provider may have accepted the email, but the application cannot
    // reconcile it by substituting the client idempotency key as a fake ID.
    if (typeof result.id !== "string" || !result.id.trim()) {
      throw new Error("Unipile accepted email without returning a provider message ID");
    }
    return {
      externalMessageId: result.id,
      threadId: result.thread_id ?? input.threadId,
    };
  }

  async reply(input: EmailComposeInput & { inReplyTo: string }) {
    const original = await this.request<UnipileEmail>(
      input.account,
      "/v2/" + encodeURIComponent(input.account.externalAccountId) + "/emails/" + encodeURIComponent(input.inReplyTo),
    );
    const messageId = header(original, "Message-ID") ?? input.inReplyTo;
    return this.send(input, messageId);
  }

  async replyAll(input: EmailComposeInput & { inReplyTo: string }) {
    const original = await this.request<UnipileEmail>(
      input.account,
      "/v2/" + encodeURIComponent(input.account.externalAccountId) + "/emails/" + encodeURIComponent(input.inReplyTo),
    );
    const sender = addresses(original.from_attendee ? [original.from_attendee] : []);
    const originalRecipients = addresses([...(original.to_attendees ?? []), ...(original.cc_attendees ?? [])]);
    const owner = input.account.address?.toLowerCase();
    const unique = (items: EmailAddress[], excluded: Set<string> = new Set()) => {
      const seen = new Set(excluded);
      return items.filter((item) => {
        const key = item.address.toLowerCase();
        if (!key || (owner && key === owner) || seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    };
    const to = unique([...input.to, ...sender]);
    const toAddresses = new Set(to.map((item) => item.address.toLowerCase()));
    const cc = unique([...(input.cc ?? []), ...originalRecipients], toAddresses);
    const messageId = header(original, "Message-ID") ?? input.inReplyTo;
    return this.send({ ...input, to, cc }, messageId);
  }

  async forward(input: EmailComposeInput & { forwardedMessageId: string }) {
    const original = await this.request<UnipileEmail>(
      input.account,
      "/v2/" + encodeURIComponent(input.account.externalAccountId) + "/emails/" + encodeURIComponent(input.forwardedMessageId),
    );
    const forwarded = [
      input.textBody ?? "",
      "",
      "---------- Forwarded message ----------",
      "From: " + (original.from_attendee?.identifier ?? ""),
      "Subject: " + (original.subject ?? ""),
      "",
      original.body_plain ?? original.body ?? "",
    ].join("\n");
    const forwardedAttachments: NonNullable<EmailComposeInput["attachments"]> = [];
    let totalBytes = 0;
    for (const attachment of original.attachments ?? []) {
      if (!attachment.id) continue;
      const downloaded = await this.getAttachment({
        account: input.account,
        messageId: input.forwardedMessageId,
        attachmentId: attachment.id,
      });
      if (downloaded.byteSize > 3 * 1024 * 1024) {
        throw new Error("Forwarded attachments exceed the native email attachment limits");
      }
      totalBytes += downloaded.byteSize;
      if (totalBytes > 9 * 1024 * 1024) {
        throw new Error("Forwarded attachments exceed the native email attachment limits");
      }
      forwardedAttachments.push({
        fileName: attachment.name ?? "attachment",
        mimeType: attachment.mime ?? "application/octet-stream",
        contentBase64: downloaded.contentBase64,
      });
    }
    const combinedAttachments = [...(input.attachments ?? []), ...forwardedAttachments];
    const combinedBytes = combinedAttachments.reduce(
      (sum, attachment) => sum + Buffer.from(attachment.contentBase64, "base64").byteLength,
      0,
    );
    if (combinedAttachments.length > 10 || combinedAttachments.some((attachment) =>
      Buffer.from(attachment.contentBase64, "base64").byteLength > 3 * 1024 * 1024) ||
      combinedBytes > 9 * 1024 * 1024) {
      throw new Error("Forwarded attachments exceed the native email attachment limits");
    }
    return this.send({
      ...input,
      textBody: forwarded,
      subject: input.subject || "Fwd: " + (original.subject ?? ""),
      attachments: combinedAttachments,
    });
  }

  async markRead(input: { account: ConnectedAccount; messageIds: string[]; read: boolean }) {
    await Promise.all(input.messageIds.map((id) => this.request(
      input.account,
      "/v2/" + encodeURIComponent(input.account.externalAccountId) + "/emails/" + encodeURIComponent(id) + (input.read ? "/read" : "/unread"),
      { method: "POST" },
    )));
  }

  async archive(input: { account: ConnectedAccount; threadIds: string[] }) {
    const folders = await this.listFolders(input.account);
    const archiveFolder = folders.find((folder) => folder.name.toUpperCase() === "ARCHIVE");
    if (!archiveFolder) throw new Error("This IMAP account does not expose an Archive folder");
    await Promise.all(input.threadIds.map(async (threadId) => {
      const messages = await this.listThreadMessages({
        account: input.account,
        threadId,
        limit: 100,
      });
      await Promise.all(messages.items.map((message) => this.request(
        input.account,
        "/v2/" + encodeURIComponent(input.account.externalAccountId) + "/emails/" + encodeURIComponent(message.externalMessageId) + "/modify",
        { method: "POST", body: JSON.stringify({ folders_ids: [archiveFolder.id] }) },
      )));
    }));
  }
}
