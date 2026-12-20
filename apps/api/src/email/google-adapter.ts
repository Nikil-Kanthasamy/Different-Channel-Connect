import { createHash } from "node:crypto";
import { ProviderRateLimitError, readProviderErrorDetail, readProviderResponseJson } from "./http-response.js";
import type { ConnectedAccount } from "../channels/adapter.js";
import type {
  EmailAddress,
  EmailComposeInput,
  EmailFolder,
  EmailProviderAdapter,
  EmailThread,
} from "./types.js";

type GmailHeader = { name?: string; value?: string };

export type GmailQuotaGate = (operation: string, account: ConnectedAccount) => Promise<void>;

function isGmailQuotaExceeded(detail: string): boolean {
  return /user rate limit exceeded|ratelimitexceeded|quotaexceeded|dailylimitexceeded/i.test(detail);
}

export function gmailQuotaOperation(path: string, method = "GET"): string {
  const query = path.includes("?") ? path.slice(path.indexOf("?") + 1) : "";
  const requestedFormat = new URLSearchParams(query).get("format")?.toLowerCase();
  const readCostTier = requestedFormat === "metadata" || requestedFormat === "minimal" ? "metadata" : "full";
  if (path === "/labels") return "labels.list";
  if (path.startsWith("/history?")) return "history.list";
  if (path === "/profile") return "profile.get";
  if (path.startsWith("/threads?")) return "threads.list";
  if (path.startsWith("/threads/") && path.endsWith("/modify")) return "threads.modify";
  if (path.startsWith("/threads/")) return "threads.get." + readCostTier;
  if (path === "/messages/send" && method.toUpperCase() === "POST") return "messages.send";
  if (path.startsWith("/messages/") && path.endsWith("/modify")) return "messages.modify";
  if (path.startsWith("/messages/")) return "messages.get." + readCostTier;
  throw new Error("Unmapped Gmail API quota operation");
}
type GmailMessage = {
  id: string;
  threadId: string;
  internalDate?: string;
  snippet?: string;
  labelIds?: string[];
  payload?: {
    headers?: GmailHeader[];
    mimeType?: string;
    body?: { data?: string; attachmentId?: string; size?: number };
    filename?: string;
    parts?: GmailMessage["payload"][];
  };
};
type GmailThread = { id: string; messages?: GmailMessage[] };

function decodeBase64Url(value: string): string {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  return Buffer.from(normalized, "base64").toString("utf8");
}
function encodeBase64Url(value: string): string {
  return Buffer.from(value, "utf8").toString("base64")
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}
function header(message: GmailMessage, name: string): string | undefined {
  return message.payload?.headers?.find((h) => h.name?.toLowerCase() === name.toLowerCase())?.value;
}
function parseAddressList(value = ""): EmailAddress[] {
  return value.split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/).map((part) => {
    const match = part.trim().match(/^(.*?)\s*<([^<>]+)>$/);
    return match
      ? { name: match[1]!.replace(/^"|"$/g, ""), address: match[2]!.trim() }
      : { address: part.trim() };
  }).filter((item) => item.address.length > 0);
}
function findBody(payload: GmailMessage["payload"], mime: string): string | undefined {
  if (!payload) return undefined;
  if (payload.mimeType === mime && payload.body?.data) return decodeBase64Url(payload.body.data);
  for (const part of payload.parts ?? []) {
    const found = findBody(part, mime);
    if (found) return found;
  }
  return undefined;
}
function collectAttachments(payload: GmailMessage["payload"]): Array<{
  fileName: string; mimeType?: string; byteSize?: number; providerFileId?: string;
}> {
  if (!payload) return [];
  const current = payload.filename && payload.body?.attachmentId
    ? [{
        fileName: payload.filename,
        mimeType: payload.mimeType,
        byteSize: payload.body.size,
        providerFileId: payload.body.attachmentId,
      }]
    : [];
  return [...current, ...(payload.parts ?? []).flatMap(collectAttachments)];
}
function toNormalized(message: GmailMessage, ownerAddress?: string) {
  const sender = parseAddressList(header(message, "From"))[0];
  const outbound = Boolean(ownerAddress && sender?.address.toLowerCase() === ownerAddress.toLowerCase());
  const timestamp = message.internalDate ? new Date(Number(message.internalDate)) : undefined;
  return {
    externalMessageId: message.id,
    externalThreadId: message.threadId,
    direction: outbound ? "OUTBOUND" as const : "INBOUND" as const,
    sender: sender ? { externalId: sender.address, address: sender.address, displayName: sender.name } : undefined,
    subject: header(message, "Subject"),
    textBody: findBody(message.payload, "text/plain") ?? message.snippet ?? "",
    htmlBody: findBody(message.payload, "text/html"),
    attachments: collectAttachments(message.payload),
    sentAt: outbound ? timestamp : undefined,
    receivedAt: outbound ? undefined : timestamp,
    metadata: { labels: message.labelIds ?? [] },
  };
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  mapper: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex++;
      results[index] = await mapper(items[index]!, index);
    }
  }));
  return results;
}

export class GmailAdapter implements EmailProviderAdapter {
  constructor(
    private readonly accessToken: (account: ConnectedAccount) => Promise<string>,
    private readonly fetcher: typeof fetch = fetch,
    private readonly quotaGate?: GmailQuotaGate,
  ) {}

  private async request<T>(account: ConnectedAccount, path: string, init: RequestInit = {}): Promise<T> {
    await this.quotaGate?.(gmailQuotaOperation(path, init.method), account);
    const token = await this.accessToken(account);
    const timeoutSignal = AbortSignal.timeout(30_000);
    const signal = init.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal;
    const response = await this.fetcher("https://gmail.googleapis.com/gmail/v1/users/me" + path, {
      ...init,
      redirect: "error",
      signal,
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
        ...init.headers,
      },
    });
    if (!response.ok) {
      const detail = await readProviderErrorDetail(response, response.status === 403 ? 4096 : 500);
      if (response.status === 429) throw new ProviderRateLimitError("Gmail API", response.headers.get("retry-after"), detail);
      // Gmail reports quota exhaustion as HTTP 403 with a quota reason, unlike ordinary throttling.
      if (response.status === 403 && isGmailQuotaExceeded(detail)) {
        throw new ProviderRateLimitError("Gmail API", response.headers.get("retry-after"), detail, Date.now(), 403);
      }
      throw new Error("Gmail API " + response.status + ": " + detail.slice(0, 500));
    }
    if (response.status === 204) return undefined as T;
    return await readProviderResponseJson<T>(response, 32 * 1024 * 1024);
  }

  async listFolders(account: ConnectedAccount): Promise<EmailFolder[]> {
    const data = await this.request<{ labels?: Array<{ id: string; name: string; messagesUnread?: number; messagesTotal?: number }> }>(account, "/labels");
    return (data.labels ?? []).map((label) => ({
      id: label.id,
      name: label.name,
      unreadCount: label.messagesUnread,
      totalCount: label.messagesTotal,
    }));
  }

  /**
   * Returns Gmail history changes since a stored history ID.
   * Persist nextPageToken until exhausted, then store historyId for the next round.
   */
  async syncHistory(input: {
    account: ConnectedAccount;
    startHistoryId: string;
    pageToken?: string;
    maxResults?: number;
  }): Promise<{
    addedMessageIds: string[];
    changedMessageIds: string[];
    deletedMessageIds: string[];
    nextPageToken?: string;
    historyId?: string;
  }> {
    if (input.account.provider !== "gmail") throw new Error("Gmail history sync requires a Gmail account");
    if (!/^\d{1,30}$/.test(input.startHistoryId)) throw new Error("Invalid Gmail start history ID");
    if (input.pageToken && input.pageToken.length > 2048) throw new Error("Invalid Gmail history page token");
    const params = new URLSearchParams({
      startHistoryId: input.startHistoryId,
      maxResults: String(Math.min(Math.max(input.maxResults ?? 100, 1), 500)),
    });
    if (input.pageToken) params.set("pageToken", input.pageToken);
    const result = await this.request<{
      history?: Array<{
        messagesAdded?: Array<{ message?: { id?: string } }>;
        messagesDeleted?: Array<{ message?: { id?: string } }>;
        labelsAdded?: Array<{ message?: { id?: string } }>;
        labelsRemoved?: Array<{ message?: { id?: string } }>;
        messages?: Array<{ id?: string }>;
      }>;
      nextPageToken?: string;
      historyId?: string;
    }>(input.account, "/history?" + params);
    const added = new Set<string>();
    const deleted = new Set<string>();
    const changed = new Set<string>();
    for (const entry of result.history ?? []) {
      for (const item of entry.messagesAdded ?? []) if (item.message?.id) added.add(item.message.id);
      for (const item of entry.messagesDeleted ?? []) if (item.message?.id) deleted.add(item.message.id);
      for (const item of [...(entry.labelsAdded ?? []), ...(entry.labelsRemoved ?? [])]) {
        if (item.message?.id) changed.add(item.message.id);
      }
      for (const item of entry.messages ?? []) if (item.id) changed.add(item.id);
    }
    for (const id of added) changed.delete(id);
    for (const id of deleted) changed.delete(id);
    return {
      addedMessageIds: [...added],
      changedMessageIds: [...changed],
      deletedMessageIds: [...deleted],
      nextPageToken: result.nextPageToken,
      historyId: result.historyId,
    };
  }

  async getCurrentHistoryId(account: ConnectedAccount): Promise<string> {
    if (account.provider !== "gmail") throw new Error("Gmail profile requires a Gmail account");
    const profile = await this.request<{ historyId?: string }>(account, "/profile");
    if (!profile.historyId || !/^\d{1,30}$/.test(profile.historyId)) {
      throw new Error("Gmail profile did not return a valid history ID");
    }
    return profile.historyId;
  }

  async getMessageById(input: { account: ConnectedAccount; messageId: string }) {
    if (input.account.provider !== "gmail") throw new Error("Gmail message lookup requires a Gmail account");
    const message = await this.request<GmailMessage>(
      input.account,
      "/messages/" + encodeURIComponent(input.messageId) + "?format=full",
    );
    return toNormalized(message, input.account.address);
  }

  async listThreads(input: { account: ConnectedAccount; folderId?: string; query?: string; cursor?: string; limit: number }) {
    const params = new URLSearchParams({ maxResults: String(Math.min(Math.max(input.limit, 1), 100)) });
    if (input.folderId) params.set("labelIds", input.folderId);
    if (input.query) params.set("q", input.query);
    if (input.cursor) params.set("pageToken", input.cursor);
    const data = await this.request<{ threads?: Array<{ id: string }>; nextPageToken?: string }>(input.account, "/threads?" + params);
    const items: EmailThread[] = await mapWithConcurrency(data.threads ?? [], 4, async (thread) => {
      const full = await this.request<GmailThread>(input.account, "/threads/" + encodeURIComponent(thread.id) + "?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Cc&metadataHeaders=Date");
      const first = full.messages?.[0];
      const last = full.messages?.at(-1);
      const participants = new Map<string, EmailAddress>();
      for (const message of full.messages ?? []) {
        for (const name of ["From", "To", "Cc"]) {
          for (const participant of parseAddressList(header(message, name))) {
            const key = participant.address.toLowerCase();
            if (key && !participants.has(key)) participants.set(key, participant);
          }
        }
      }
      return {
        externalThreadId: thread.id,
        subject: first ? header(first, "Subject") : undefined,
        participants: [...participants.values()],
        lastMessageAt: last?.internalDate ? new Date(Number(last.internalDate)) : undefined,
      };
    });
    return { items, nextCursor: data.nextPageToken };
  }

  async listThreadMessages(input: { account: ConnectedAccount; threadId: string; cursor?: string; limit: number }) {
    const thread = await this.request<GmailThread>(input.account, "/threads/" + encodeURIComponent(input.threadId) + "?format=full");
    const items = (thread.messages ?? []).slice(-Math.min(Math.max(input.limit, 1), 100)).map((message) => toNormalized(message, input.account.address));
    return { items };
  }

  async getAttachment(input: { account: ConnectedAccount; messageId: string; attachmentId: string }) {
    await this.quotaGate?.("attachments.get", input.account);
    const token = await this.accessToken(input.account);
    const response = await this.fetcher(
      "https://gmail.googleapis.com/gmail/v1/users/me/messages/" + encodeURIComponent(input.messageId) +
        "/attachments/" + encodeURIComponent(input.attachmentId),
      {
        headers: { Authorization: "Bearer " + token, Accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
      },
    );
    if (!response.ok) {
      const detail = await readProviderErrorDetail(response, response.status === 403 ? 4096 : 500);
      if (response.status === 429) throw new ProviderRateLimitError("Gmail API", response.headers.get("retry-after"), detail);
      if (response.status === 403 && isGmailQuotaExceeded(detail)) {
        throw new ProviderRateLimitError("Gmail API", response.headers.get("retry-after"), detail, Date.now(), 403);
      }
      throw new Error("Gmail API " + response.status + ": " + detail.slice(0, 500));
    }
    const maxResponseBytes = 14 * 1024 * 1024;
    const declaredLength = Number(response.headers.get("content-length"));
    if (Number.isFinite(declaredLength) && declaredLength > maxResponseBytes) {
      await response.body?.cancel();
      throw new Error("Gmail attachment exceeds the 10 MiB retrieval limit");
    }
    if (!response.body) throw new Error("Gmail returned an empty attachment response");
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let responseBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        responseBytes += value.byteLength;
        if (responseBytes > maxResponseBytes) {
          await reader.cancel();
          throw new Error("Gmail attachment exceeds the 10 MiB retrieval limit");
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const result = JSON.parse(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString("utf8")) as {
      data?: string; size?: number;
    };
    if (typeof result.data !== "string") {
      throw new Error("Gmail returned an attachment response without content data");
    }
    const encoded = result.data;
    const maxBytes = 10 * 1024 * 1024;
    if ((result.size ?? 0) > maxBytes || encoded.length > Math.ceil(maxBytes / 3) * 4 + 4) {
      throw new Error("Gmail attachment exceeds the 10 MiB retrieval limit");
    }
    // Buffer.from(base64) is deliberately permissive; reject malformed provider payloads
    // instead of silently returning truncated or partially decoded attachment contents.
    if (!/^[A-Za-z0-9_-]*={0,2}$/.test(encoded) || (encoded.includes("=") && encoded.length % 4 !== 0)) {
      throw new Error("Gmail returned malformed attachment data");
    }
    const unpadded = encoded.replace(/=+$/, "");
    if (unpadded.length % 4 === 1) throw new Error("Gmail returned malformed attachment data");
    const standardBase64 = unpadded.replace(/-/g, "+").replace(/_/g, "/");
    const contentBase64 = standardBase64 + "=".repeat((4 - standardBase64.length % 4) % 4);
    const decoded = Buffer.from(contentBase64, "base64");
    const byteSize = decoded.byteLength;
    if (byteSize > maxBytes) {
      throw new Error("Gmail attachment exceeds the 10 MiB retrieval limit");
    }
    // Reject non-canonical trailing pad bits that permissive base64 decoders silently ignore.
    if (decoded.toString("base64url") !== unpadded) {
      throw new Error("Gmail returned malformed attachment data");
    }
    if (result.size !== undefined && (!Number.isSafeInteger(result.size) || result.size !== byteSize)) {
      throw new Error("Gmail attachment size did not match its decoded content");
    }
    return { contentBase64, byteSize };
  }

  async sendEmail(input: EmailComposeInput) {
    const cleanHeader = (value: string) => value.replace(/[\r\n\x00-\x1f\x7f]/g, " ").trim();
    const recipients = (label: string, list: EmailAddress[] = []) =>
      list.length ? label + ": " + list.map((item) => {
        const address = cleanHeader(item.address);
        if (!item.name) return address;
        const name = cleanHeader(item.name).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
        return '"' + name + '" <' + address + ">";
      }).join(", ") + "\r\n" : "";
    const subject = cleanHeader(input.subject);
    const subjectHeader = /[^\x20-\x7e]/.test(subject)
      ? "=?UTF-8?B?" + Buffer.from(subject, "utf8").toString("base64") + "?="
      : subject;
    const headers =
      recipients("To", input.to) +
      recipients("Cc", input.cc) +
      recipients("Bcc", input.bcc) +
      "Subject: " + subjectHeader + "\r\n" +
      (input.inReplyToHeader ? "In-Reply-To: " + cleanHeader(input.inReplyToHeader) + "\r\n" : "") +
      (input.referencesHeader ? "References: " + cleanHeader(input.referencesHeader) + "\r\n" : "") +
      "MIME-Version: 1.0\r\n";
    const encodePart = (value: string) => Buffer.from(value, "utf8").toString("base64").match(/.{1,76}/g)?.join("\r\n") ?? "";
    let mimeBody: string;
    if (input.htmlBody && input.textBody) {
      const boundary = "dc-alt-" + createHash("sha256").update(input.idempotencyKey).digest("hex").slice(0, 24);
      mimeBody = "Content-Type: multipart/alternative; boundary=\"" + boundary + "\"\r\n\r\n" +
        "--" + boundary + "\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n" +
        encodePart(input.textBody) + "\r\n--" + boundary + "\r\nContent-Type: text/html; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n" +
        encodePart(input.htmlBody) + "\r\n--" + boundary + "--";
    } else if (input.htmlBody) {
      mimeBody = "Content-Type: text/html; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n" + encodePart(input.htmlBody);
    } else {
      mimeBody = "Content-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n" + encodePart(input.textBody ?? "");
    }
    let messageBody = mimeBody;
    if (input.attachments?.length) {
      const boundary = "dc-mixed-" + createHash("sha256").update(input.idempotencyKey + ":attachments").digest("hex").slice(0, 24);
      const attachmentParts = input.attachments.map((attachment) => {
        const mimeType = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(attachment.mimeType)
          ? attachment.mimeType
          : "application/octet-stream";
        const safeName = attachment.fileName.replace(/[\r\n\x00-\x1f\x7f]/g, "_").replace(/["\\]/g, "_");
        const encodedName = encodeURIComponent(attachment.fileName).replace(/['()*]/g, (char) =>
          "%" + char.charCodeAt(0).toString(16).toUpperCase());
        const fallbackName = safeName.replace(/[^\x20-\x7e]/g, "_");
        return "--" + boundary + "\r\n" +
          "Content-Type: " + mimeType + "; name=\"" + fallbackName + "\"\r\n" +
          "Content-Transfer-Encoding: base64\r\n" +
          "Content-Disposition: attachment; filename=\"" + fallbackName + "\"; filename*=UTF-8''" + encodedName + "\r\n\r\n" +
          (attachment.contentBase64.match(/.{1,76}/g)?.join("\r\n") ?? "") + "\r\n";
      }).join("");
      messageBody = "Content-Type: multipart/mixed; boundary=\"" + boundary + "\"\r\n\r\n" +
        "--" + boundary + "\r\n" + mimeBody + "\r\n" +
        attachmentParts + "--" + boundary + "--";
    }
    const result = await this.request<{ id: string; threadId: string }>(input.account, "/messages/send", {
      method: "POST",
      body: JSON.stringify({ raw: encodeBase64Url(headers + messageBody), threadId: input.threadId }),
    });
    return { externalMessageId: result.id, threadId: result.threadId };
  }

  async reply(input: EmailComposeInput & { inReplyTo: string }) {
    const original = await this.request<GmailMessage>(input.account, "/messages/" + encodeURIComponent(input.inReplyTo) + "?format=metadata&metadataHeaders=Message-ID&metadataHeaders=References&metadataHeaders=Subject");
    const messageId = header(original, "Message-ID");
    const priorReferences = header(original, "References");
    const referencesHeader = [priorReferences, messageId].filter(Boolean).join(" ");
    const originalSubject = header(original, "Subject") ?? "";
    return this.sendEmail({
      ...input,
      subject: input.subject || (originalSubject.startsWith("Re:") ? originalSubject : "Re: " + originalSubject),
      threadId: input.threadId ?? original.threadId,
      inReplyToHeader: messageId,
      referencesHeader: referencesHeader || undefined,
    });
  }
  async replyAll(input: EmailComposeInput & { inReplyTo: string }) {
    const original = await this.request<GmailMessage>(input.account, "/messages/" + encodeURIComponent(input.inReplyTo) + "?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Cc&metadataHeaders=Message-ID&metadataHeaders=References&metadataHeaders=Subject");
    const owner = input.account.address?.toLowerCase();
    const sender = parseAddressList(header(original, "From"));
    const originalTo = parseAddressList(header(original, "To"));
    const originalCc = parseAddressList(header(original, "Cc"));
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
    const to = unique(isOwnMessage ? [...originalTo, ...originalCc] : [...sender]);
    const cc = unique(isOwnMessage ? [] : [...originalTo, ...originalCc])
      .filter((item) => !to.some((recipient) => recipient.address.toLowerCase() === item.address.toLowerCase()));
    const messageId = header(original, "Message-ID");
    const referencesHeader = [header(original, "References"), messageId].filter(Boolean).join(" ");
    const originalSubject = header(original, "Subject") ?? "";
    return this.sendEmail({
      ...input,
      to: to.length ? to : input.to,
      cc,
      subject: input.subject || (originalSubject.startsWith("Re:") ? originalSubject : "Re: " + originalSubject),
      threadId: input.threadId ?? original.threadId,
      inReplyToHeader: messageId,
      referencesHeader: referencesHeader || undefined,
    });
  }
  async forward(input: EmailComposeInput & { forwardedMessageId: string }) {
    const original = await this.request<GmailMessage>(input.account, "/messages/" + encodeURIComponent(input.forwardedMessageId) + "?format=full");
    const originalSubject = header(original, "Subject") ?? "";
    const forwardedBody = [
      input.textBody ?? "",
      "",
      "---------- Forwarded message ----------",
      "From: " + (header(original, "From") ?? ""),
      "Subject: " + originalSubject,
      "",
      findBody(original.payload, "text/plain") ?? original.snippet ?? "",
    ].join("\n");
    const forwardedAttachments: NonNullable<EmailComposeInput["attachments"]> = [];
    for (const attachment of collectAttachments(original.payload)) {
      if (!attachment.providerFileId) continue;
      const downloaded = await this.getAttachment({
        account: input.account,
        messageId: input.forwardedMessageId,
        attachmentId: attachment.providerFileId,
      });
      if (downloaded.byteSize > 3 * 1024 * 1024) {
        throw new Error("Forwarded attachments exceed the email attachment limits");
      }
      forwardedAttachments.push({
        fileName: attachment.fileName,
        mimeType: attachment.mimeType ?? "application/octet-stream",
        contentBase64: downloaded.contentBase64,
      });
    }
    const combinedAttachments = [...(input.attachments ?? []), ...forwardedAttachments];
    const attachmentSizes = combinedAttachments.map((item) => Buffer.from(item.contentBase64, "base64").byteLength);
    if (combinedAttachments.length > 10 || attachmentSizes.some((size) => size > 3 * 1024 * 1024) ||
      attachmentSizes.reduce((sum, size) => sum + size, 0) > 9 * 1024 * 1024) {
      throw new Error("Forwarded attachments exceed the email attachment limits");
    }
    return this.sendEmail({
      ...input,
      subject: input.subject || (originalSubject.startsWith("Fwd:") ? originalSubject : "Fwd: " + originalSubject),
      textBody: forwardedBody,
      attachments: combinedAttachments,
    });
  }

  async markRead(input: { account: ConnectedAccount; messageIds: string[]; read: boolean }) {
    await Promise.all(input.messageIds.map((id) => this.request(input.account, "/messages/" + encodeURIComponent(id) + "/modify", {
      method: "POST",
      body: JSON.stringify(input.read ? { removeLabelIds: ["UNREAD"] } : { addLabelIds: ["UNREAD"] }),
    })));
  }

  async archive(input: { account: ConnectedAccount; threadIds: string[] }) {
    await Promise.all(input.threadIds.map((id) => this.request(input.account, "/threads/" + encodeURIComponent(id) + "/modify", {
      method: "POST",
      body: JSON.stringify({ removeLabelIds: ["INBOX"] }),
    })));
  }
}
