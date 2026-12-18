import type { ConnectedAccount } from "../channels/adapter.js";
import { ProviderRateLimitError, readProviderErrorDetail, readProviderResponseJson } from "./http-response.js";
import type {
  EmailAddress,
  EmailComposeInput,
  EmailFolder,
  EmailProviderAdapter,
  EmailThread,
} from "./types.js";

type GraphAddress = { emailAddress?: { name?: string; address?: string } };

export type MicrosoftGraphQuotaGate = (operation: string, account: ConnectedAccount) => Promise<void>;

function microsoftGraphQuotaOperation(path: string, method = "GET"): string {
  const pathname = path.split("?")[0] ?? path;
  const verb = method.toUpperCase();
  if (pathname === "/me/mailFolders" && verb === "GET") return "folders.list";
  if (/^\/me\/mailFolders\/[^/]+\/messages\/delta$/.test(pathname)) return "messages.delta";
  if (/^\/me\/messages\/[^/]+\/attachments$/.test(pathname)) return "attachments.list";
  if (pathname === "/me/messages" || /^\/me\/mailFolders\/[^/]+\/messages$/.test(pathname)) return "messages.list";
  if (pathname === "/me/sendMail" && verb === "POST") return "messages.send";
  if (/^\/me\/messages\/[^/]+\/replyAll$/.test(pathname) && verb === "POST") return "messages.reply_all";
  if (/^\/me\/messages\/[^/]+\/reply$/.test(pathname) && verb === "POST") return "messages.reply";
  if (/^\/me\/messages\/[^/]+\/forward$/.test(pathname) && verb === "POST") return "messages.forward";
  if (/^\/me\/messages\/[^/]+\/move$/.test(pathname) && verb === "POST") return "messages.move";
  if (/^\/me\/messages\/[^/]+$/.test(pathname) && verb === "PATCH") return "messages.modify";
  throw new Error("Unmapped Microsoft Graph quota operation");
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

type GraphAttachment = {
  id: string;
  name?: string;
  contentType?: string;
  size?: number;
  "@odata.type"?: string;
};
type GraphDeltaMessage = GraphMessage & { "@removed"?: { reason?: string } };
export interface OutlookDeltaPage {
  items: ReturnType<typeof graphMessage>[];
  deletedMessageIds: string[];
  nextCursor?: string;
  deltaCursor?: string;
}

type GraphMessage = {
  id: string;
  conversationId: string;
  subject?: string;
  body?: { contentType?: string; content?: string };
  from?: GraphAddress;
  toRecipients?: GraphAddress[];
  ccRecipients?: GraphAddress[];
  receivedDateTime?: string;
  sentDateTime?: string;
  isRead?: boolean;
  hasAttachments?: boolean;
  internetMessageId?: string;
  attachments?: GraphAttachment[];
};
function graphCursorPath(cursor?: string): string | undefined {
  if (!cursor) return undefined;
  try {
    const url = new URL(cursor);
    if (
      url.origin !== "https://graph.microsoft.com" ||
      !url.pathname.startsWith("/v1.0/") ||
      url.username ||
      url.password ||
      url.hash
    ) {
      throw new Error("Invalid Microsoft Graph pagination cursor");
    }
    return url.pathname.slice("/v1.0".length) + url.search;
  } catch {
    throw new Error("Invalid Microsoft Graph pagination cursor");
  }
}

function graphAddresses(items: GraphAddress[] = []): EmailAddress[] {
  return items.flatMap((item) => item.emailAddress?.address
    ? [{ address: item.emailAddress.address, name: item.emailAddress.name }]
    : []);
}
function graphMessage(message: GraphMessage, ownerAddress?: string) {
  const from = graphAddresses(message.from ? [message.from] : [])[0];
  const outbound = Boolean(ownerAddress && from?.address.toLowerCase() === ownerAddress.toLowerCase());
  return {
    externalMessageId: message.id,
    externalThreadId: message.conversationId,
    direction: outbound ? "OUTBOUND" as const : "INBOUND" as const,
    sender: from ? { externalId: from.address, address: from.address, displayName: from.name } : undefined,
    subject: message.subject,
    textBody: message.body?.contentType?.toLowerCase() === "text" ? message.body.content : undefined,
    htmlBody: message.body?.contentType?.toLowerCase() === "html" ? message.body.content : undefined,
    sentAt: outbound && (message.sentDateTime ?? message.receivedDateTime)
      ? new Date(message.sentDateTime ?? message.receivedDateTime!)
      : undefined,
    receivedAt: !outbound && (message.receivedDateTime ?? message.sentDateTime)
      ? new Date(message.receivedDateTime ?? message.sentDateTime!)
      : undefined,
    attachments: (message.attachments ?? [])
      .filter((attachment) => !attachment["@odata.type"] || attachment["@odata.type"] === "#microsoft.graph.fileAttachment")
      .map((attachment) => ({
        fileName: attachment.name ?? "attachment",
        mimeType: attachment.contentType,
        byteSize: attachment.size,
        providerFileId: attachment.id,
      })),
    metadata: { isRead: message.isRead, hasAttachments: message.hasAttachments, internetMessageId: message.internetMessageId },
  };
}

export class MicrosoftGraphAdapter implements EmailProviderAdapter {
  constructor(
    private readonly accessToken: (account: ConnectedAccount) => Promise<string>,
    private readonly fetcher: typeof fetch = fetch,
    private readonly quotaGate?: MicrosoftGraphQuotaGate,
  ) {}

  private async request<T>(account: ConnectedAccount, path: string, init: RequestInit = {}): Promise<T> {
    await this.quotaGate?.(microsoftGraphQuotaOperation(path, init.method), account);
    const token = await this.accessToken(account);
    const timeoutSignal = AbortSignal.timeout(30_000);
    const signal = init.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal;
    const response = await this.fetcher("https://graph.microsoft.com/v1.0" + path, {
      ...init,
      redirect: "error",
      signal,
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
        Prefer: 'outlook.body-content-type="html"',
        ...init.headers,
      },
    });
    if (!response.ok) {
      const detail = await readProviderErrorDetail(response);
      if (response.status === 429) throw new ProviderRateLimitError("Microsoft Graph", response.headers.get("retry-after"), detail);
      throw new Error("Microsoft Graph " + response.status + ": " + detail.slice(0, 500));
    }
    if (response.status === 204 || response.status === 202) return undefined as T;
    return await readProviderResponseJson<T>(response, 32 * 1024 * 1024);
  }

  async listFolders(account: ConnectedAccount): Promise<EmailFolder[]> {
    const data = await this.request<{ value?: Array<{ id: string; displayName: string; unreadItemCount?: number; totalItemCount?: number }> }>(account, "/me/mailFolders?$top=100");
    return (data.value ?? []).map((folder) => ({
      id: folder.id,
      name: folder.displayName,
      unreadCount: folder.unreadItemCount,
      totalCount: folder.totalItemCount,
    }));
  }

  /**
   * Fetches one page of Microsoft Graph per-folder delta changes.
   * Persist nextCursor until the round completes; then persist deltaCursor
   * and use it as the cursor for the next synchronization round.
   */
  async syncFolderDelta(input: {
    account: ConnectedAccount;
    folderId: string;
    cursor?: string;
    pageSize?: number;
  }): Promise<OutlookDeltaPage> {
    if (input.account.provider !== "outlook") {
      throw new Error("Outlook delta sync requires an Outlook account");
    }
    if (!input.folderId || input.folderId.length > 512) {
      throw new Error("Invalid Outlook folder ID");
    }
    const folderPath = "/me/mailFolders/" + encodeURIComponent(input.folderId) + "/messages/delta";
    const cursorPath = graphCursorPath(input.cursor);
    if (cursorPath && cursorPath.split("?")[0] !== folderPath) {
      throw new Error("Invalid Microsoft Graph delta cursor");
    }
    const params = new URLSearchParams({
      "$top": String(Math.min(Math.max(input.pageSize ?? 50, 1), 100)),
      "$select": "id,conversationId,subject,body,from,toRecipients,ccRecipients,receivedDateTime,sentDateTime,isRead,hasAttachments,internetMessageId",
    });
    const page = await this.request<{
      value?: GraphDeltaMessage[];
      "@odata.nextLink"?: string;
      "@odata.deltaLink"?: string;
    }>(input.account, cursorPath ?? folderPath + "?" + params);
    const changes = page.value ?? [];
    const deletedMessageIds = changes
      .filter((message) => Boolean(message["@removed"]))
      .map((message) => message.id);
    const liveMessages = changes.filter((message) => !message["@removed"]);
    const items = await mapWithConcurrency(liveMessages, 4, async (message) => {
      if (!message.hasAttachments) return graphMessage(message, input.account.address);
      const attachmentPage = await this.request<{ value?: GraphAttachment[] }>(
        input.account,
        "/me/messages/" + encodeURIComponent(message.id) + "/attachments?$select=id,name,contentType,size",
      );
      return graphMessage({ ...message, attachments: attachmentPage.value ?? [] }, input.account.address);
    });
    return {
      items,
      deletedMessageIds,
      nextCursor: page["@odata.nextLink"],
      deltaCursor: page["@odata.deltaLink"],
    };
  }

  async listThreads(input: { account: ConnectedAccount; folderId?: string; query?: string; cursor?: string; limit: number }) {
    const folder = input.folderId ? "/me/mailFolders/" + encodeURIComponent(input.folderId) + "/messages" : "/me/messages";
    const params = new URLSearchParams({
      "$top": String(Math.min(Math.max(input.limit, 1), 100)),
      "$select": "id,conversationId,subject,from,toRecipients,ccRecipients,receivedDateTime,sentDateTime,isRead",
      "$orderby": "receivedDateTime desc",
    });
    if (input.query) params.set("$search", '"' + input.query.replace(/"/g, "") + '"');
    const cursorPath = graphCursorPath(input.cursor);
    const page = await this.request<{ value?: GraphMessage[]; "@odata.nextLink"?: string }>(
      input.account,
      cursorPath ?? folder + "?" + params,
    );
    return this.groupThreads(page);
  }

  private groupThreads(page: { value?: GraphMessage[]; "@odata.nextLink"?: string }) {
    const grouped = new Map<string, EmailThread>();
    for (const message of page.value ?? []) {
      const existing = grouped.get(message.conversationId);
      const from = graphAddresses(message.from ? [message.from] : [])[0];
      const messageDate = message.receivedDateTime ?? message.sentDateTime;
      if (!existing) grouped.set(message.conversationId, {
        externalThreadId: message.conversationId,
        subject: message.subject,
        participants: [],
        lastMessageAt: messageDate ? new Date(messageDate) : undefined,
      });
      const thread = grouped.get(message.conversationId)!;
      if (messageDate) {
        const timestamp = new Date(messageDate);
        if (!thread.lastMessageAt || timestamp > thread.lastMessageAt) thread.lastMessageAt = timestamp;
      }
      for (const participant of [...(from ? [from] : []), ...graphAddresses(message.toRecipients), ...graphAddresses(message.ccRecipients)]) {
        if (!thread.participants.some((item) => item.address.toLowerCase() === participant.address.toLowerCase())) {
          thread.participants.push(participant);
        }
      }
    }
    return {
      items: [...grouped.values()],
      nextCursor: page["@odata.nextLink"],
    };
  }

  async listThreadMessages(input: { account: ConnectedAccount; threadId: string; cursor?: string; limit: number }) {
    const params = new URLSearchParams({
      "$top": String(Math.min(Math.max(input.limit, 1), 100)),
      "$filter": "conversationId eq '" + input.threadId.replace(/'/g, "''") + "'",
      "$select": "id,conversationId,subject,body,from,toRecipients,receivedDateTime,sentDateTime,isRead,hasAttachments,internetMessageId",
      "$orderby": "receivedDateTime desc",
    });
    const path = graphCursorPath(input.cursor) ?? "/me/messages?" + params;
    const data = await this.request<{ value?: GraphMessage[]; "@odata.nextLink"?: string }>(input.account, path);
    const items = await mapWithConcurrency(data.value ?? [], 4, async (message) => {
      if (!message.hasAttachments) return graphMessage(message, input.account.address);
      const attachmentPage = await this.request<{ value?: GraphAttachment[] }>(
        input.account,
        "/me/messages/" + encodeURIComponent(message.id) + "/attachments?$select=id,name,contentType,size",
      );
      return graphMessage({ ...message, attachments: attachmentPage.value ?? [] }, input.account.address);
    });
    return { items, nextCursor: data["@odata.nextLink"] };
  }

  async getAttachment(input: { account: ConnectedAccount; messageId: string; attachmentId: string }) {
    await this.quotaGate?.("attachments.get", input.account);
    const token = await this.accessToken(input.account);
    const response = await this.fetcher(
      "https://graph.microsoft.com/v1.0/me/messages/" + encodeURIComponent(input.messageId) +
        "/attachments/" + encodeURIComponent(input.attachmentId) + "/$value",
      {
        headers: { Authorization: "Bearer " + token },
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
      },
    );
    if (!response.ok) {
      const detail = await readProviderErrorDetail(response);
      if (response.status === 429) throw new ProviderRateLimitError("Microsoft Graph", response.headers.get("retry-after"), detail);
      throw new Error("Microsoft Graph " + response.status + ": " + detail.slice(0, 500));
    }
    const maxResponseBytes = 10 * 1024 * 1024;
    const declaredLength = Number(response.headers.get("content-length"));
    if (Number.isFinite(declaredLength) && declaredLength > maxResponseBytes) {
      await response.body?.cancel();
      throw new Error("Outlook attachment exceeds the 10 MiB retrieval limit");
    }
    if (!response.body) throw new Error("Microsoft Graph returned an empty attachment response");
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
          throw new Error("Outlook attachment exceeds the 10 MiB retrieval limit");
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
    const graphRecipients = (items: EmailAddress[] = []) => items.map((item) => ({
      emailAddress: { address: item.address, name: item.name },
    }));
    await this.request(input.account, "/me/sendMail", {
      method: "POST",
      body: JSON.stringify({
        message: {
          subject: input.subject,
          body: { contentType: input.htmlBody ? "HTML" : "Text", content: input.htmlBody ?? input.textBody ?? "" },
          toRecipients: graphRecipients(input.to),
          ccRecipients: graphRecipients(input.cc),
          bccRecipients: graphRecipients(input.bcc),
          attachments: (input.attachments ?? []).map((attachment) => ({
            "@odata.type": "#microsoft.graph.fileAttachment",
            name: attachment.fileName,
            contentType: attachment.mimeType,
            contentBytes: attachment.contentBase64,
          })),
        },
        saveToSentItems: true,
      }),
    });
    return { externalMessageId: "accepted-" + input.idempotencyKey, threadId: input.threadId };
  }

  async reply(input: EmailComposeInput & { inReplyTo: string }) {
    await this.request(input.account, "/me/messages/" + encodeURIComponent(input.inReplyTo) + "/reply", {
      method: "POST",
      body: JSON.stringify({ comment: input.textBody ?? input.htmlBody ?? "" }),
    });
    return { externalMessageId: "reply-accepted-" + input.idempotencyKey, threadId: input.threadId };
  }

  async replyAll(input: EmailComposeInput & { inReplyTo: string }) {
    await this.request(input.account, "/me/messages/" + encodeURIComponent(input.inReplyTo) + "/replyAll", {
      method: "POST",
      body: JSON.stringify({ comment: input.textBody ?? input.htmlBody ?? "" }),
    });
    return { externalMessageId: "reply-all-accepted-" + input.idempotencyKey, threadId: input.threadId };
  }

  async forward(input: EmailComposeInput & { forwardedMessageId: string }) {
    await this.request(input.account, "/me/messages/" + encodeURIComponent(input.forwardedMessageId) + "/forward", {
      method: "POST",
      body: JSON.stringify({
        comment: input.textBody ?? input.htmlBody ?? "",
        toRecipients: input.to.map((item) => ({ emailAddress: { address: item.address, name: item.name } })),
      }),
    });
    return { externalMessageId: "forward-accepted-" + input.idempotencyKey, threadId: input.threadId };
  }

  async markRead(input: { account: ConnectedAccount; messageIds: string[]; read: boolean }) {
    await Promise.all(input.messageIds.map((id) => this.request(input.account, "/me/messages/" + encodeURIComponent(id), {
      method: "PATCH",
      body: JSON.stringify({ isRead: input.read }),
    })));
  }

  async archive(input: { account: ConnectedAccount; threadIds: string[] }) {
    // Graph archives messages, not conversation IDs. Resolve conversation messages first.
    await Promise.all(input.threadIds.map(async (threadId) => {
      const params = new URLSearchParams({ "$filter": "conversationId eq '" + threadId.replace(/'/g, "''") + "'", "$select": "id" });
      const result = await this.request<{ value?: Array<{ id: string }> }>(input.account, "/me/messages?" + params);
      await Promise.all((result.value ?? []).map(({ id }) => this.request(input.account, "/me/messages/" + encodeURIComponent(id) + "/move", {
        method: "POST",
        body: JSON.stringify({ destinationId: "archive" }),
      })));
    }));
  }
}
