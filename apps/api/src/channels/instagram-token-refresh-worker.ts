import { Prisma, PrismaClient, Provider } from "@prisma/client";
import { refreshInstagramLongLivedToken } from "./instagram-cloud.js";
import { decodeActiveEncryptionKey, decodeEncryptionKeyring, decryptSecret, encryptSecret } from "../security/token-crypto.js";
import { runWithRedisLease, type RedisLeaseClient } from "../email/distributed-lease.js";

const REFRESH_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
const REFRESH_BATCH_SIZE = 100;
const POLL_INTERVAL_MS = 6 * 60 * 60 * 1000;

export function getInstagramTokenRefreshBatchOffset(now: Date, dueCount: number): number {
  if (!Number.isSafeInteger(dueCount) || dueCount <= REFRESH_BATCH_SIZE) return 0;
  const pollWindow = Math.floor(now.getTime() / POLL_INTERVAL_MS);
  return (pollWindow * REFRESH_BATCH_SIZE) % dueCount;
}

function sealToken(token: string): Uint8Array<ArrayBuffer> {
  const encrypted = encryptSecret(token, decodeActiveEncryptionKey(), process.env.TOKEN_ENCRYPTION_KEY_ID || "local-v1");
  const bytes = Buffer.from(JSON.stringify(encrypted), "utf8");
  const result = new Uint8Array(new ArrayBuffer(bytes.length));
  result.set(bytes);
  return result;
}

function openToken(cipher: Uint8Array | null): string {
  if (!cipher) throw new Error("Instagram access token is missing");
  return decryptSecret(JSON.parse(Buffer.from(cipher).toString("utf8")), decodeEncryptionKeyring());
}

export interface InstagramTokenRefreshWorkerOptions {
  leaseClient?: RedisLeaseClient;
  fetcher?: typeof fetch;
  now?: () => Date;
  pollIntervalMs?: number;
}

export async function refreshDueInstagramTokens(
  prisma: PrismaClient,
  options: Pick<InstagramTokenRefreshWorkerOptions, "leaseClient" | "fetcher" | "now"> = {},
): Promise<{ examined: number; refreshed: number; failed: number }> {
  const now = (options.now ?? (() => new Date()))();
  const accounts = await prisma.channelAccount.findMany({
    where: { provider: Provider.INSTAGRAM, status: "CONNECTED" },
    select: { id: true, tenantId: true, agentId: true },
  });
  if (accounts.length === 0) return { examined: 0, refreshed: 0, failed: 0 };
  const dueWhere = {
    channelAccountId: { in: accounts.map((account) => account.id) },
    expiresAt: { gt: now, lte: new Date(now.getTime() + REFRESH_WINDOW_MS) },
  };
  const dueCount = await prisma.encryptedCredential.count({ where: dueWhere });
  if (dueCount === 0) return { examined: 0, refreshed: 0, failed: 0 };
  // Rotate through a stable account-ID ordering on each poll. A repeatedly
  // failing early-expiry batch must not permanently starve later accounts.
  const credentials = await prisma.encryptedCredential.findMany({
    where: dueWhere,
    select: { channelAccountId: true, accessTokenCipher: true },
    orderBy: { channelAccountId: "asc" },
    skip: getInstagramTokenRefreshBatchOffset(now, dueCount),
    take: REFRESH_BATCH_SIZE,
  });
  const accountById = new Map(accounts.map((account) => [account.id, account]));
  const due = credentials.flatMap((credential) => {
    const account = accountById.get(credential.channelAccountId);
    return account ? [{ ...credential, channelAccount: account }] : [];
  });
  let refreshed = 0;
  let failed = 0;
  for (const credential of due) {
    const accountId = credential.channelAccountId;
    let didRefresh = false;
    const work = async (signal?: AbortSignal): Promise<void> => {
      // Re-read immediately before refresh so a stale worker cannot overwrite a newer token.
      const current = await prisma.encryptedCredential.findUnique({
        where: { channelAccountId: accountId },
        select: { accessTokenCipher: true, expiresAt: true },
      });
      const checkedAt = (options.now ?? (() => new Date()))();
      if (!current?.accessTokenCipher || !current.expiresAt ||
          current.expiresAt <= checkedAt || current.expiresAt.getTime() > checkedAt.getTime() + REFRESH_WINDOW_MS) return;
      const token = openToken(current.accessTokenCipher);
      const result = await refreshInstagramLongLivedToken(token, options.fetcher, signal);
      if (signal?.aborted) throw signal.reason ?? new Error("Instagram token refresh lease was lost");
      const expiresAt = new Date((options.now ?? (() => new Date()))().getTime() + result.expiresIn * 1000);
      const updated = await prisma.$transaction(async (tx) => {
        if (signal?.aborted) throw signal.reason ?? new Error("Instagram token refresh lease was lost");
        const write = await tx.encryptedCredential.updateMany({
          where: { channelAccountId: accountId, accessTokenCipher: current.accessTokenCipher, expiresAt: current.expiresAt },
          data: {
            accessTokenCipher: sealToken(result.accessToken),
            encryptionKeyId: process.env.TOKEN_ENCRYPTION_KEY_ID || "local-v1",
            expiresAt,
          },
        });
        if (write.count !== 1) return 0;
        if (signal?.aborted) throw signal.reason ?? new Error("Instagram token refresh lease was lost");
        await tx.auditLog.create({
          data: {
            tenantId: credential.channelAccount.tenantId,
            agentId: credential.channelAccount.agentId,
            action: "channel_account.token_refreshed",
            resourceType: "channel_account",
            resourceId: accountId,
            metadata: { provider: "instagram", source: "automatic", expiresAt: expiresAt.toISOString() } as Prisma.InputJsonValue,
          },
        });
        if (signal?.aborted) throw signal.reason ?? new Error("Instagram token refresh lease was lost");
        return 1;
      });
      didRefresh = updated === 1;
    };
    try {
      if (options.leaseClient) {
        await runWithRedisLease(options.leaseClient, "instagram-token-refresh:" + accountId, work);
      } else {
        await work();
      }
      if (didRefresh) refreshed++;
    } catch (error) {
      failed++;
      console.error("Instagram token refresh failed for account", accountId, error);
    }
  }
  return { examined: due.length, refreshed, failed };
}

export function startInstagramTokenRefreshWorker(
  prisma: PrismaClient,
  options: InstagramTokenRefreshWorkerOptions = {},
): () => Promise<void> {
  let stopped = false;
  let running = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let resolveIdle: (() => void) | undefined;
  const poll = async () => {
    if (stopped) return;
    running = true;
    try {
      const result = await refreshDueInstagramTokens(prisma, options);
      if (result.examined) console.info("Instagram token refresh batch", result);
    } catch (error) {
      console.error("Instagram token refresh worker failed", error);
    } finally {
      running = false;
      resolveIdle?.();
      resolveIdle = undefined;
      if (!stopped) {
        timer = setTimeout(() => void poll(), options.pollIntervalMs ?? POLL_INTERVAL_MS);
        timer.unref?.();
      }
    }
  };
  void poll();
  return async () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    if (running) await new Promise<void>((resolve) => { resolveIdle = resolve; });
  };
}
