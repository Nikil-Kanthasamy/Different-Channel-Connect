import { createHash } from "node:crypto";
import { Prisma, PrismaClient, Provider } from "@prisma/client";
import type { ConnectedAccount } from "../channels/adapter.js";
import { getProvider } from "../channels/catalog.js";
import { createEmailAdapterRegistry } from "./registry.js";
import type { GmailQuotaGate } from "./google-adapter.js";
import type { MicrosoftGraphQuotaGate } from "./microsoft-adapter.js";
import type { UnipileEmailQuotaGate } from "./unipile-email-adapter.js";
import type { NativeEmailQuotaGate } from "./native-imap-smtp-adapter.js";
import { markEmailReconnectRequired, resolveEmailAccessToken, resolveNativeImapSmtpCredentials } from "./token-resolver.js";
import type { EmailProviderAdapter, EmailThread } from "./types.js";
import { runWithRedisLease, type RedisLeaseClient } from "./distributed-lease.js";
import { findMissingImapMessageIds, parseNativeImapUidCheckpoint } from "./native-imap-smtp-adapter.js";
import { ProviderRateLimitError } from "./http-response.js";
import {
  recordEmailSyncAccountConsidered,
  recordEmailSyncAccountRunFailure,
  recordEmailSyncAccountSkippedByLease,
  recordEmailSyncCycleFailure,
  recordEmailSyncAccountWithoutError,
  recordEmailSyncCycleCompleted,
  recordEmailSyncCycleStarted,
} from "./email-sync-observability.js";

type FolderProgress = { nextCursor?: string; deltaCursor?: string; uidCursor?: string; uidBaseline?: string; uidNextCursor?: string; uidAuditAt?: string };
type AccountProgress = { folders: Record<string, FolderProgress>; gmailHistoryId?: string; gmailInitialHistoryId?: string; gmailPageToken?: string; gmailTargetHistoryId?: string };

export function buildSyncedAttachmentId(
  messageId: string,
  attachment: { providerFileId?: string; fileName: string },
  index: number,
): string {
  const key = attachment.providerFileId || (attachment.fileName + ":" + index);
  const digest = createHash("sha256").update(key).digest("hex");
  return "sync:" + messageId + ":" + digest;
}

export function isGmailHistoryMessageNotFound(error: unknown): boolean {
  return /^Gmail API 404:/.test(error instanceof Error ? error.message : String(error));
}

export function isOutlookDeltaCursorExpired(error: unknown): boolean {
  return /^Microsoft Graph 410:/.test(error instanceof Error ? error.message : String(error));
}

/** Quota 403s are retryable throttles; other provider 401/403 responses require reconnect. */
export function isEmailAuthorizationFailure(error: unknown): boolean {
  if (error instanceof ProviderRateLimitError) return false;
  return /^(?:Gmail API|Microsoft Graph) (?:401|403):/.test(error instanceof Error ? error.message : String(error));
}

export function assertThreadPaginationComplete(hasMorePages: boolean): void {
  if (hasMorePages) {
    throw new Error("Email provider exceeded the 10-page message pagination limit for a thread");
  }
}

export function getEmailSyncRetryDelayMs(attempts: number, retryAfterMs = 0): number {
  if (!Number.isSafeInteger(attempts) || attempts < 1) throw new Error("Retry attempts must be a positive safe integer");
  if (!Number.isFinite(retryAfterMs) || retryAfterMs < 0) throw new Error("Retry-After must be a non-negative finite duration");
  const boundedAttempts = Math.min(attempts, 10);
  const exponentialDelay = Math.min(60_000 * (2 ** (boundedAttempts - 1)), 30 * 60_000);
  return Math.max(exponentialDelay, retryAfterMs);
}

export function parseEmailSyncProgress(value: string | null | undefined): AccountProgress {
  if (!value) return { folders: {} };
  try {
    const parsed = JSON.parse(value) as AccountProgress;
    if (!parsed || typeof parsed !== "object" || !parsed.folders || typeof parsed.folders !== "object") {
      return { folders: {} };
    }
    return parsed;
  } catch {
    return { folders: {} };
  }
}

async function replaceEmailAccountSnapshot(
  prisma: PrismaClient,
  accountId: string,
  progress: AccountProgress,
  signal?: AbortSignal,
): Promise<void> {
  // Snapshot deletion, cursor replacement, and sync marker reset must commit
  // together; otherwise a DB error can strand an empty account without a cursor.
  await prisma.$transaction(async (tx) => {
    throwIfLeaseLost(signal);
    await tx.conversation.deleteMany({ where: { channelAccountId: accountId } });
    throwIfLeaseLost(signal);
    await tx.syncCursor.upsert({
      where: { channelAccountId: accountId },
      create: { channelAccountId: accountId, cursor: JSON.stringify(progress) },
      update: { cursor: JSON.stringify(progress) },
    });
    throwIfLeaseLost(signal);
    await tx.channelAccount.update({ where: { id: accountId }, data: { lastSyncAt: null } });
    throwIfLeaseLost(signal);
  });
}

/**
 * Reconcile one IMAP folder's local index against a successful live UID
 * inventory. Scope both deletions to the owning account and folder.
 */
export async function resetImapAccountForUidValidityChange(
  prisma: PrismaClient,
  accountId: string,
  folderIds: string[],
  getCheckpoint: (folderId: string) => Promise<string>,
  signal?: AbortSignal,
): Promise<AccountProgress> {
  const progress: AccountProgress = { folders: {} };
  for (const folderId of folderIds) {
    progress.folders[folderId] = { uidBaseline: await getCheckpoint(folderId) };
    throwIfLeaseLost(signal);
  }
  await replaceEmailAccountSnapshot(prisma, accountId, progress, signal);
  return progress;
}

export async function reconcileImapFolderExpunges(
  prisma: PrismaClient,
  accountId: string,
  folderId: string,
  indexedExternalMessageIds: string[],
  inventoryUids: number[],
  signal?: AbortSignal,
): Promise<string[]> {
  const missingIds = findMissingImapMessageIds(folderId, indexedExternalMessageIds, inventoryUids);
  if (!missingIds.length) return [];
  throwIfLeaseLost(signal);
  await prisma.message.deleteMany({
    where: {
      externalMessageId: { in: missingIds },
      conversation: { channelAccountId: accountId },
    },
  });
  throwIfLeaseLost(signal);
  await prisma.conversation.deleteMany({
    where: {
      channelAccountId: accountId,
      externalThreadId: { startsWith: folderId + "::" },
      messages: { none: {} },
    },
  });
  return missingIds;
}

function throwIfLeaseLost(signal?: AbortSignal): void {
  if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("Email sync lease was lost");
}

function jsonValue(value: unknown): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(value ?? {})) as Prisma.InputJsonValue;
}

async function persistThreadPage(
  prisma: PrismaClient,
  accountId: string,
  connected: ConnectedAccount,
  adapter: EmailProviderAdapter,
  threads: EmailThread[],
  signal?: AbortSignal,
) {
  for (const thread of threads) {
    throwIfLeaseLost(signal);
    const conversation = await prisma.conversation.upsert({
      where: { channelAccountId_externalThreadId: { channelAccountId: accountId, externalThreadId: thread.externalThreadId } },
      create: {
        channelAccountId: accountId,
        externalThreadId: thread.externalThreadId,
        subject: thread.subject,
        participantSummary: jsonValue(thread.participants),
        lastMessageAt: thread.lastMessageAt,
      },
      update: {
        subject: thread.subject,
        participantSummary: jsonValue(thread.participants),
        lastMessageAt: thread.lastMessageAt,
      },
      select: { id: true },
    });
    let messageCursor: string | undefined;
    const seenMessageCursors = new Set<string>();
    let hasMoreMessagePages = false;
    for (let messagePage = 0; messagePage < 10; messagePage += 1) {
      throwIfLeaseLost(signal);
      const page = await adapter.listThreadMessages({
        account: connected,
        threadId: thread.externalThreadId,
        cursor: messageCursor,
        limit: 100,
      });
      throwIfLeaseLost(signal);
      for (const message of page.items) {
        throwIfLeaseLost(signal);
        const saved = await prisma.message.upsert({
        where: { conversationId_externalMessageId: { conversationId: conversation.id, externalMessageId: message.externalMessageId } },
        create: {
          conversationId: conversation.id,
          externalMessageId: message.externalMessageId,
          direction: message.direction,
          senderExternalId: message.sender?.externalId ?? message.sender?.address,
          senderDisplayName: message.sender?.displayName,
          subject: message.subject,
          textBody: message.textBody,
          htmlBody: message.htmlBody,
          sentAt: message.sentAt,
          receivedAt: message.receivedAt,
          metadata: jsonValue(message.metadata),
        },
        update: {
          direction: message.direction,
          senderExternalId: message.sender?.externalId ?? message.sender?.address,
          senderDisplayName: message.sender?.displayName,
          subject: message.subject,
          textBody: message.textBody,
          htmlBody: message.htmlBody,
          sentAt: message.sentAt,
          receivedAt: message.receivedAt,
          metadata: jsonValue(message.metadata),
        },
        select: { id: true },
      });
      for (const [attachmentIndex, attachment] of (message.attachments ?? []).entries()) {
        throwIfLeaseLost(signal);
        const attachmentId = buildSyncedAttachmentId(saved.id, attachment, attachmentIndex);
        await prisma.messageAttachment.upsert({
          where: { id: attachmentId },
          create: {
            id: attachmentId,
            messageId: saved.id,
            fileName: attachment.fileName,
            mimeType: attachment.mimeType,
            byteSize: attachment.byteSize === undefined ? undefined : BigInt(attachment.byteSize),
            providerFileId: attachment.providerFileId,
          },
          update: {
            fileName: attachment.fileName,
            mimeType: attachment.mimeType,
            byteSize: attachment.byteSize === undefined ? undefined : BigInt(attachment.byteSize),
            providerFileId: attachment.providerFileId,
          },
        });
      }
      }
      hasMoreMessagePages = Boolean(page.nextCursor);
      if (!hasMoreMessagePages) break;
      if (seenMessageCursors.has(page.nextCursor!)) {
        throw new Error("Email provider repeated a message pagination cursor");
      }
      seenMessageCursors.add(page.nextCursor!);
      messageCursor = page.nextCursor;
    }
    assertThreadPaginationComplete(hasMoreMessagePages);
  }
}

async function persistNormalizedMessage(
  prisma: PrismaClient,
  accountId: string,
  message: import("../channels/adapter.js").NormalizedMessage,
  folderId?: string,
  signal?: AbortSignal,
) {
  throwIfLeaseLost(signal);
  const conversation = await prisma.conversation.upsert({
    where: { channelAccountId_externalThreadId: { channelAccountId: accountId, externalThreadId: message.externalThreadId } },
    create: {
      channelAccountId: accountId,
      externalThreadId: message.externalThreadId,
      subject: message.subject,
      lastMessageAt: message.sentAt ?? message.receivedAt,
    },
    update: {
      subject: message.subject,
      lastMessageAt: message.sentAt ?? message.receivedAt,
    },
    select: { id: true },
  });
  throwIfLeaseLost(signal);
  const existing = await prisma.message.findUnique({
    where: { conversationId_externalMessageId: { conversationId: conversation.id, externalMessageId: message.externalMessageId } },
    select: { metadata: true },
  });
  const existingMetadata = existing?.metadata && typeof existing.metadata === "object" && !Array.isArray(existing.metadata)
    ? existing.metadata as Record<string, unknown>
    : {};
  const messageMetadata = message.metadata && typeof message.metadata === "object" && !Array.isArray(message.metadata)
    ? message.metadata as Record<string, unknown>
    : {};
  const existingFolderIds = Array.isArray(existingMetadata.folderIds)
    ? existingMetadata.folderIds.filter((value): value is string => typeof value === "string")
    : [];
  const mergedMetadata = {
    ...existingMetadata,
    ...messageMetadata,
    ...(folderId ? { folderIds: [...new Set([...existingFolderIds, folderId])] } : {}),
  };
  const saved = await prisma.message.upsert({
    where: { conversationId_externalMessageId: { conversationId: conversation.id, externalMessageId: message.externalMessageId } },
    create: {
      conversationId: conversation.id,
      externalMessageId: message.externalMessageId,
      direction: message.direction,
      senderExternalId: message.sender?.externalId ?? message.sender?.address,
      senderDisplayName: message.sender?.displayName,
      subject: message.subject,
      textBody: message.textBody,
      htmlBody: message.htmlBody,
      sentAt: message.sentAt,
      receivedAt: message.receivedAt,
      metadata: jsonValue(mergedMetadata),
    },
    update: {
      direction: message.direction,
      senderExternalId: message.sender?.externalId ?? message.sender?.address,
      senderDisplayName: message.sender?.displayName,
      subject: message.subject,
      textBody: message.textBody,
      htmlBody: message.htmlBody,
      sentAt: message.sentAt,
      receivedAt: message.receivedAt,
      metadata: jsonValue(mergedMetadata),
    },
    select: { id: true },
  });
  for (const [attachmentIndex, attachment] of (message.attachments ?? []).entries()) {
    throwIfLeaseLost(signal);
    const attachmentId = buildSyncedAttachmentId(saved.id, attachment, attachmentIndex);
    await prisma.messageAttachment.upsert({
      where: { id: attachmentId },
      create: {
        id: attachmentId,
        messageId: saved.id,
        fileName: attachment.fileName,
        mimeType: attachment.mimeType,
        byteSize: attachment.byteSize === undefined ? undefined : BigInt(attachment.byteSize),
        providerFileId: attachment.providerFileId,
      },
      update: {
        fileName: attachment.fileName,
        mimeType: attachment.mimeType,
        byteSize: attachment.byteSize === undefined ? undefined : BigInt(attachment.byteSize),
        providerFileId: attachment.providerFileId,
      },
    });
  }
}

export interface EmailSyncWorkerOptions {
  intervalMs?: number;
  accountIntervalMs?: number;
  pageSize?: number;
  onError?: (accountId: string, error: unknown) => void;
  leaseClient?: RedisLeaseClient;
  leaseTtlMs?: number;
  gmailQuotaGate?: GmailQuotaGate;
  microsoftGraphQuotaGate?: MicrosoftGraphQuotaGate;
  unipileEmailQuotaGate?: UnipileEmailQuotaGate;
  nativeEmailQuotaGate?: NativeEmailQuotaGate;
}

export function startEmailSyncWorker(prisma: PrismaClient, options: EmailSyncWorkerOptions = {}) {
  const intervalMs = options.intervalMs ?? 60_000;
  const accountIntervalMs = options.accountIntervalMs ?? 5 * 60_000;
  const pageSize = Math.min(Math.max(options.pageSize ?? 25, 1), 100);
  let stopped = false;
  let running = false;
  let resolveIdle: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  async function syncAccount(account: {
    id: string;
    tenantId: string;
    provider: Provider;
    externalAccountId: string;
    displayName: string | null;
    emailAddress: string | null;
    metadata: Prisma.JsonValue | null;
    lastSyncAt: Date | null;
    syncRetryAttempts: number;
    syncRetryAt: Date | null;
  }, signal?: AbortSignal) {
    throwIfLeaseLost(signal);
    if (!["GMAIL", "OUTLOOK", "IMAP_SMTP"].includes(account.provider)) return;
    if (account.syncRetryAt && account.syncRetryAt.getTime() > Date.now()) return;
    const cursorRow = await prisma.syncCursor.findUnique({ where: { channelAccountId: account.id } });
    const progress = parseEmailSyncProgress(cursorRow?.cursor);
    const hasPendingPage = Boolean(progress.gmailPageToken) || Object.values(progress.folders).some((state) => Boolean(state.nextCursor || state.uidNextCursor || state.uidBaseline));
    if (!hasPendingPage && account.lastSyncAt && Date.now() - account.lastSyncAt.getTime() < accountIntervalMs) return;
    const providerId = account.provider.toLowerCase();
    const definition = getProvider(providerId);
    if (!definition) return;
    const connected: ConnectedAccount = {
      provider: providerId as ConnectedAccount["provider"],
      externalAccountId: account.externalAccountId,
      displayName: account.displayName ?? undefined,
      address: account.emailAddress ?? undefined,
      capabilities: definition.capabilities,
      metadata: {
        ...(account.metadata && typeof account.metadata === "object" && !Array.isArray(account.metadata)
          ? account.metadata as Record<string, unknown>
          : {}),
        channelAccountId: account.id,
        tenantId: account.tenantId,
      },
    };
    const registry = createEmailAdapterRegistry(
      () => resolveEmailAccessToken(prisma, account.id),
      (nativeAccount) => resolveNativeImapSmtpCredentials(prisma, String(nativeAccount.metadata?.channelAccountId ?? "")),
      options.gmailQuotaGate,
      options.microsoftGraphQuotaGate,
      options.unipileEmailQuotaGate,
      options.nativeEmailQuotaGate,
    );
    const adapter = registry.get(providerId, connected);
    if (!adapter) return;
    const folders = await adapter.listFolders(connected);
    throwIfLeaseLost(signal);
    if (account.provider === "GMAIL" && !progress.gmailHistoryId && !progress.gmailInitialHistoryId && "getCurrentHistoryId" in adapter) {
      const gmailAdapter = adapter as EmailProviderAdapter & { getCurrentHistoryId(account: ConnectedAccount): Promise<string> };
      progress.gmailInitialHistoryId = await gmailAdapter.getCurrentHistoryId(connected);
      throwIfLeaseLost(signal);
      await prisma.syncCursor.upsert({
        where: { channelAccountId: account.id },
        create: { channelAccountId: account.id, cursor: JSON.stringify(progress) },
        update: { cursor: JSON.stringify(progress) },
      });
    }
    if (account.provider === "GMAIL" && "syncHistory" in adapter && progress.gmailHistoryId) {
      const gmailAdapter = adapter as EmailProviderAdapter & {
        syncHistory(input: { account: ConnectedAccount; startHistoryId: string; pageToken?: string; maxResults?: number }): Promise<{
          addedMessageIds: string[]; changedMessageIds: string[]; deletedMessageIds: string[]; nextPageToken?: string; historyId?: string;
        }>;
        getMessageById(input: { account: ConnectedAccount; messageId: string }): Promise<import("../channels/adapter.js").NormalizedMessage>;
        getCurrentHistoryId(account: ConnectedAccount): Promise<string>;
      };
      try {
        const page = await gmailAdapter.syncHistory({
          account: connected,
          startHistoryId: progress.gmailHistoryId,
          pageToken: progress.gmailPageToken,
          maxResults: 500,
        });
        throwIfLeaseLost(signal);
        const deletedIds = new Set(page.deletedMessageIds);
        const missingDuringHydration: string[] = [];
        const changedIds = [...new Set([...page.addedMessageIds, ...page.changedMessageIds])]
          .filter((messageId) => !deletedIds.has(messageId));
        for (const messageId of changedIds) {
          try {
            const message = await gmailAdapter.getMessageById({ account: connected, messageId });
            throwIfLeaseLost(signal);
            await persistNormalizedMessage(prisma, account.id, message, undefined, signal);
          } catch (error) {
            // A message can be deleted after its history event was read but before
            // hydration. Treat that race as a deletion; other provider failures retry.
            if (!isGmailHistoryMessageNotFound(error)) throw error;
            missingDuringHydration.push(messageId);
          }
        }
        const deletedMessageIds = [...new Set([...page.deletedMessageIds, ...missingDuringHydration])];
        if (deletedMessageIds.length) {
          throwIfLeaseLost(signal);
          await prisma.message.deleteMany({
            where: {
              externalMessageId: { in: deletedMessageIds },
              conversation: { is: { channelAccountId: account.id } },
            },
          });
        }
        if (page.nextPageToken) {
          progress.gmailPageToken = page.nextPageToken;
          progress.gmailTargetHistoryId = page.historyId ?? progress.gmailTargetHistoryId;
        } else {
          progress.gmailHistoryId = page.historyId ?? progress.gmailTargetHistoryId ?? progress.gmailHistoryId;
          delete progress.gmailPageToken;
          delete progress.gmailTargetHistoryId;
          throwIfLeaseLost(signal);
          await prisma.channelAccount.update({ where: { id: account.id }, data: { lastSyncAt: new Date() } });
        }
        throwIfLeaseLost(signal);
        await prisma.syncCursor.upsert({
          where: { channelAccountId: account.id },
          create: { channelAccountId: account.id, cursor: JSON.stringify(progress) },
          update: { cursor: JSON.stringify(progress) },
        });
        return;
      } catch (error) {
        if (!isGmailHistoryMessageNotFound(error)) throw error;
        // Gmail history expires; discard the stale checkpoint and rebuild a full snapshot.
        delete progress.gmailHistoryId;
        delete progress.gmailPageToken;
        delete progress.gmailTargetHistoryId;
        progress.gmailInitialHistoryId = await gmailAdapter.getCurrentHistoryId(connected);
        throwIfLeaseLost(signal);
        await prisma.syncCursor.upsert({
          where: { channelAccountId: account.id },
          create: { channelAccountId: account.id, cursor: JSON.stringify(progress) },
          update: { cursor: JSON.stringify(progress) },
        });
      }
    }
    if (account.provider === "OUTLOOK" && "syncFolderDelta" in adapter) {
      for (const folder of folders) {
        const folderProgress = progress.folders[folder.id] ?? {};
        const deltaAdapter = adapter as EmailProviderAdapter & {
          syncFolderDelta(input: { account: ConnectedAccount; folderId: string; cursor?: string; pageSize?: number }): Promise<{
            items: Array<import("../channels/adapter.js").NormalizedMessage>;
            deletedMessageIds: string[];
            nextCursor?: string;
            deltaCursor?: string;
          }>;
        };
        let page: Awaited<ReturnType<typeof deltaAdapter.syncFolderDelta>>;
        try {
          page = await deltaAdapter.syncFolderDelta({
            account: connected,
            folderId: folder.id,
            cursor: folderProgress.nextCursor ?? folderProgress.deltaCursor,
            pageSize,
          });
          throwIfLeaseLost(signal);
        } catch (error) {
          if (!isOutlookDeltaCursorExpired(error) || !(folderProgress.nextCursor || folderProgress.deltaCursor)) throw error;
          // Microsoft Graph can invalidate an old delta token. Rebuild the
          // account snapshot rather than risk retaining messages whose folder
          // membership was not tracked by an older checkpoint format.
          progress.folders = {};
          await replaceEmailAccountSnapshot(prisma, account.id, progress, signal);
          return;
        }
        for (const message of page.items) {
          await persistNormalizedMessage(prisma, account.id, message, folder.id, signal);
        }
        if (page.deletedMessageIds.length) {
          const removed = await prisma.message.findMany({
            where: {
              externalMessageId: { in: page.deletedMessageIds },
              conversation: { is: { channelAccountId: account.id } },
            },
            select: { id: true, metadata: true },
          });
          for (const saved of removed) {
            const metadata = saved.metadata && typeof saved.metadata === "object" && !Array.isArray(saved.metadata)
              ? saved.metadata as Record<string, unknown>
              : {};
            if (!Array.isArray(metadata.folderIds)) continue;
            const remainingFolders = metadata.folderIds.filter((value): value is string => typeof value === "string" && value !== folder.id);
            if (remainingFolders.length === metadata.folderIds.length) continue;
            if (remainingFolders.length === 0) {
              throwIfLeaseLost(signal);
              await prisma.message.delete({ where: { id: saved.id } });
            } else {
              throwIfLeaseLost(signal);
              await prisma.message.update({
                where: { id: saved.id },
                data: { metadata: jsonValue({ ...metadata, folderIds: remainingFolders }) },
              });
            }
          }
        }
        if (page.nextCursor) {
          progress.folders[folder.id] = { nextCursor: page.nextCursor };
        } else if (page.deltaCursor) {
          progress.folders[folder.id] = { deltaCursor: page.deltaCursor };
        } else {
          delete progress.folders[folder.id];
        }
        throwIfLeaseLost(signal);
        await prisma.syncCursor.upsert({
          where: { channelAccountId: account.id },
          create: { channelAccountId: account.id, cursor: JSON.stringify(progress) },
          update: { cursor: JSON.stringify(progress) },
        });
      }
      if (!Object.values(progress.folders).some((state) => state.nextCursor)) {
        throwIfLeaseLost(signal);
        await prisma.channelAccount.update({ where: { id: account.id }, data: { lastSyncAt: new Date() } });
      }
      return;
    }
    if (account.provider === "IMAP_SMTP" && "syncFolderSinceUid" in adapter && "getFolderUidCheckpoint" in adapter) {
      const imapAdapter = adapter as EmailProviderAdapter & {
        getFolderUidCheckpoint(input: { account: ConnectedAccount; folderId: string }): Promise<string>;
        getFolderUidInventory(input: { account: ConnectedAccount; folderId: string }): Promise<{ uidValidity: string; uids: number[] }>;
        syncFolderSinceUid(input: { account: ConnectedAccount; folderId: string; afterUid: string; limit: number }): Promise<{
          items: Array<import("../channels/adapter.js").NormalizedMessage>;
          nextCursor?: string;
          hasMore: boolean;
          resetRequired?: boolean;
        }>;
      };
      let allFoldersComplete = true;
      for (const folder of folders) {
        const folderProgress = progress.folders[folder.id] ?? {};
        if (folderProgress.uidCursor !== undefined || folderProgress.uidNextCursor !== undefined) {
          const checkpoint = folderProgress.uidNextCursor ?? folderProgress.uidCursor!;
          throwIfLeaseLost(signal);
          const page = await imapAdapter.syncFolderSinceUid({
            account: connected,
            folderId: folder.id,
            afterUid: checkpoint,
            limit: pageSize,
          });
          throwIfLeaseLost(signal);
          if (page.resetRequired) {
            // UIDVALIDITY changed: UID references in every folder may now be stale.
            // Clear this account's indexed mailbox snapshot and establish fresh
            // baselines before rebuilding, rather than associating old UIDs with
            // new messages.
            Object.assign(progress, await resetImapAccountForUidValidityChange(
              prisma,
              account.id,
              folders.map((currentFolder) => currentFolder.id),
              (folderId) => imapAdapter.getFolderUidCheckpoint({ account: connected, folderId }),
              signal,
            ));
            return;
          }
          for (const message of page.items) {
            await persistNormalizedMessage(prisma, account.id, message, folder.id, signal);
          }
          if (page.hasMore) {
            progress.folders[folder.id] = { ...folderProgress, uidNextCursor: page.nextCursor ?? checkpoint };
            allFoldersComplete = false;
          } else {
            progress.folders[folder.id] = { uidCursor: page.nextCursor ?? checkpoint };
          }
        } else {
          const baseline = folderProgress.uidBaseline ?? await imapAdapter.getFolderUidCheckpoint({
            account: connected,
            folderId: folder.id,
          });
          const page = await adapter.listThreads({
            account: connected,
            folderId: folder.id,
            cursor: folderProgress.nextCursor,
            limit: pageSize,
          });
          await persistThreadPage(prisma, account.id, connected, adapter, page.items, signal);
          if (page.nextCursor) {
            progress.folders[folder.id] = { nextCursor: page.nextCursor, uidBaseline: baseline };
            allFoldersComplete = false;
          } else {
            progress.folders[folder.id] = { uidCursor: baseline };
          }
        }
        const currentFolderProgress = progress.folders[folder.id] ?? {};
        const lastUidAudit = currentFolderProgress.uidAuditAt ? Date.parse(currentFolderProgress.uidAuditAt) : 0;
        if (!lastUidAudit || Date.now() - lastUidAudit >= 24 * 60 * 60 * 1000) {
          // IMAP UIDs are monotonic, but expunges can remove older messages below
          // the incremental checkpoint. A daily inventory pass reconciles those
          // deletions without resetting the mailbox's incremental sync cursor.
          const inventory = await imapAdapter.getFolderUidInventory({ account: connected, folderId: folder.id });
          throwIfLeaseLost(signal);
          const checkpointValue = currentFolderProgress.uidNextCursor ?? currentFolderProgress.uidCursor ?? currentFolderProgress.uidBaseline;
          const knownUidValidity = checkpointValue ? parseNativeImapUidCheckpoint(checkpointValue).uidValidity : undefined;
          if (knownUidValidity && inventory.uidValidity && knownUidValidity !== inventory.uidValidity) {
            // UIDVALIDITY invalidates every UID in the folder. Clear the account
            // snapshot and rebuild from fresh per-folder baselines.
            Object.assign(progress, await resetImapAccountForUidValidityChange(
              prisma,
              account.id,
              folders.map((currentFolder) => currentFolder.id),
              (folderId) => imapAdapter.getFolderUidCheckpoint({ account: connected, folderId }),
              signal,
            ));
            return;
          }
          const indexed = await prisma.message.findMany({
            where: {
              externalMessageId: { startsWith: folder.id + "::" },
              conversation: { channelAccountId: account.id },
            },
            select: { externalMessageId: true },
          });
          await reconcileImapFolderExpunges(
            prisma,
            account.id,
            folder.id,
            indexed.map((message) => message.externalMessageId),
            inventory.uids,
            signal,
          );
          progress.folders[folder.id] = {
            ...(progress.folders[folder.id] ?? {}),
            uidAuditAt: new Date().toISOString(),
          };
        }
        throwIfLeaseLost(signal);
        await prisma.syncCursor.upsert({
          where: { channelAccountId: account.id },
          create: { channelAccountId: account.id, cursor: JSON.stringify(progress) },
          update: { cursor: JSON.stringify(progress) },
        });
      }
      if (allFoldersComplete) {
        throwIfLeaseLost(signal);
        await prisma.channelAccount.update({ where: { id: account.id }, data: { lastSyncAt: new Date() } });
      }
      return;
    }

    let allFoldersComplete = true;
    for (const folder of folders) {
      const folderProgress = progress.folders[folder.id] ?? {};
      let page: Awaited<ReturnType<EmailProviderAdapter["listThreads"]>>;
      try {
        page = await adapter.listThreads({
          account: connected,
          folderId: folder.id,
          cursor: folderProgress.nextCursor,
          limit: pageSize,
        });
      } catch (error) {
        // A lease can be lost while the provider request is in flight. Never
        // interpret cancellation as an expired cursor or issue a second request.
        throwIfLeaseLost(signal);
        if (!folderProgress.nextCursor) throw error;
        // Expired provider cursors must not strand an account permanently; restart
        // this folder from its first page. Upserts make replay safe.
        delete progress.folders[folder.id];
        throwIfLeaseLost(signal);
        page = await adapter.listThreads({
          account: connected,
          folderId: folder.id,
          limit: pageSize,
        });
        throwIfLeaseLost(signal);
      }
      await persistThreadPage(prisma, account.id, connected, adapter, page.items, signal);
      if (page.nextCursor) {
        progress.folders[folder.id] = { nextCursor: page.nextCursor };
        allFoldersComplete = false;
      } else {
        delete progress.folders[folder.id];
      }
      // Commit each folder checkpoint independently so a later folder failure
      // cannot force already-indexed folders to replay from their first page.
      throwIfLeaseLost(signal);
      await prisma.syncCursor.upsert({
        where: { channelAccountId: account.id },
        create: { channelAccountId: account.id, cursor: JSON.stringify(progress) },
        update: { cursor: JSON.stringify(progress) },
      });
    }
    throwIfLeaseLost(signal);
    await prisma.syncCursor.upsert({
      where: { channelAccountId: account.id },
      create: { channelAccountId: account.id, cursor: JSON.stringify(progress) },
      update: { cursor: JSON.stringify(progress) },
    });
    if (allFoldersComplete) {
      throwIfLeaseLost(signal);
      await prisma.channelAccount.update({ where: { id: account.id }, data: { lastSyncAt: new Date() } });
      if (account.provider === "GMAIL" && progress.gmailInitialHistoryId) {
        progress.gmailHistoryId = progress.gmailInitialHistoryId;
        delete progress.gmailInitialHistoryId;
        delete progress.gmailPageToken;
        delete progress.gmailTargetHistoryId;
        throwIfLeaseLost(signal);
        await prisma.syncCursor.upsert({
          where: { channelAccountId: account.id },
          create: { channelAccountId: account.id, cursor: JSON.stringify(progress) },
          update: { cursor: JSON.stringify(progress) },
        });
      }
    }
  }

  async function tick() {
    if (stopped || running) return;
    running = true;
    recordEmailSyncCycleStarted();
    try {
      const now = new Date();
      const accounts = await prisma.channelAccount.findMany({
        where: {
          status: "CONNECTED",
          provider: { in: ["GMAIL", "OUTLOOK", "IMAP_SMTP"] },
          OR: [{ syncRetryAt: null }, { syncRetryAt: { lte: now } }],
        },
        select: {
          id: true, tenantId: true, agentId: true, provider: true, externalAccountId: true, displayName: true,
          emailAddress: true, metadata: true, lastSyncAt: true,
          syncRetryAttempts: true, syncRetryAt: true,
        },
        orderBy: [{ lastSyncAt: "asc" }, { createdAt: "asc" }],
        take: 50,
      });
      for (const account of accounts) {
        if (stopped) break;
        let leaseLostDuringRun = false;
        try {
          recordEmailSyncAccountConsidered();
          if (options.leaseClient) {
            const acquired = await runWithRedisLease(
              options.leaseClient,
              "email-sync:account:" + account.id,
              (signal) => syncAccount(account, signal),
              {
                ttlMs: options.leaseTtlMs ?? 5 * 60_000,
                onLeaseLost: () => { leaseLostDuringRun = true; },
              },
            );
            if (!acquired && leaseLostDuringRun) {
              throw new Error("Redis email sync lease was lost while processing the account");
            }
            if (!acquired) {
              recordEmailSyncAccountSkippedByLease();
              continue;
            }
          } else {
            await syncAccount(account);
          }
          await prisma.channelAccount.updateMany({
            where: { id: account.id, status: "CONNECTED" },
            data: { syncRetryAttempts: 0, syncRetryAt: null },
          });
          recordEmailSyncAccountWithoutError();
        } catch (error) {
          recordEmailSyncAccountRunFailure();
          options.onError?.(account.id, error);
          if (leaseLostDuringRun) {
            // The next lease owner is responsible for retry scheduling. Writing
            // backoff here could race with that owner's successful completion.
            console.error("Email sync lease lost; leaving retry state to the next owner", { accountId: account.id, error });
            continue;
          }
          const message = error instanceof Error ? error.message : String(error);
          if (isEmailAuthorizationFailure(error)) {
            await markEmailReconnectRequired(prisma, {
              id: account.id, tenantId: account.tenantId, agentId: account.agentId,
              provider: account.provider as "GMAIL" | "OUTLOOK",
            }).catch(() => false);
          } else {
            const attempts = Math.min(account.syncRetryAttempts + 1, 10);
            const providerRetryAfterMs = error instanceof ProviderRateLimitError ? error.retryAfterMs ?? 0 : 0;
            const delayMs = getEmailSyncRetryDelayMs(attempts, providerRetryAfterMs);
            await prisma.channelAccount.updateMany({
              where: { id: account.id, status: "CONNECTED" },
              data: { syncRetryAttempts: attempts, syncRetryAt: new Date(Date.now() + delayMs) },
            }).catch((persistError) => {
              console.error("Could not persist email sync retry schedule", { accountId: account.id, error: persistError });
            });
          }
          console.error("Email background sync failed", { accountId: account.id, error });
        }
      }
    } catch (error) {
      recordEmailSyncCycleFailure();
      console.error("Email background sync cycle failed", error);
    } finally {
      recordEmailSyncCycleCompleted();
      running = false;
      resolveIdle?.();
      resolveIdle = undefined;
      if (!stopped) {
        timer = setTimeout(() => void tick(), intervalMs);
        timer.unref?.();
      }
    }
  }

  void tick();
  return async () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    if (running) await new Promise<void>((resolve) => { resolveIdle = resolve; });
  };
}
