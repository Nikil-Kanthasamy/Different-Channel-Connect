import type { PrismaClient } from "@prisma/client";

const DEFAULT_BATCH_SIZE = 500;
const DEFAULT_POLL_INTERVAL_MS = 60 * 60 * 1000;

export interface SessionCleanupOptions {
  batchSize?: number;
  pollIntervalMs?: number;
  now?: () => Date;
}

type ExpiringRecordDelegate = {
  findMany(args: {
    where: { expiresAt: { lte: Date } };
    select: { id: true };
    orderBy: { expiresAt: "asc" };
    take: number;
  }): Promise<Array<{ id: string }>>;
  deleteMany(args: {
    where: { id: { in: string[] }; expiresAt: { lte: Date } };
  }): Promise<{ count: number }>;
};

async function deleteExpiredFromDelegate(
  delegate: ExpiringRecordDelegate,
  now: Date,
  batchSize: number,
): Promise<{ deleted: number; batches: number }> {
  let deleted = 0;
  let batches = 0;
  while (true) {
    const expired = await delegate.findMany({
      where: { expiresAt: { lte: now } },
      select: { id: true },
      orderBy: { expiresAt: "asc" },
      take: batchSize,
    });
    if (expired.length === 0) break;
    const result = await delegate.deleteMany({
      where: { id: { in: expired.map((record) => record.id) }, expiresAt: { lte: now } },
    });
    deleted += result.count;
    batches += 1;
    if (expired.length < batchSize) break;
  }
  return { deleted, batches };
}

function getCleanupBatchSize(batchSize = DEFAULT_BATCH_SIZE): number {
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 5_000) {
    throw new Error("Session cleanup batchSize must be an integer between 1 and 5000");
  }
  return batchSize;
}

export async function deleteExpiredSessions(
  prisma: PrismaClient,
  options: Pick<SessionCleanupOptions, "batchSize" | "now"> = {},
): Promise<{ deleted: number; batches: number }> {
  const batchSize = getCleanupBatchSize(options.batchSize);
  const now = (options.now ?? (() => new Date()))();
  return deleteExpiredFromDelegate(prisma.session as unknown as ExpiringRecordDelegate, now, batchSize);
}

export async function deleteExpiredConnectionAttempts(
  prisma: PrismaClient,
  options: Pick<SessionCleanupOptions, "batchSize" | "now"> = {},
): Promise<{ deleted: number; batches: number }> {
  const batchSize = getCleanupBatchSize(options.batchSize);
  const now = (options.now ?? (() => new Date()))();
  const [oauth, unipile] = await Promise.all([
    deleteExpiredFromDelegate(prisma.oAuthAttempt as unknown as ExpiringRecordDelegate, now, batchSize),
    deleteExpiredFromDelegate(prisma.unipileConnectionAttempt as unknown as ExpiringRecordDelegate, now, batchSize),
  ]);
  return { deleted: oauth.deleted + unipile.deleted, batches: oauth.batches + unipile.batches };
}

export function startSessionCleanupWorker(
  prisma: PrismaClient,
  options: SessionCleanupOptions = {},
): () => Promise<void> {
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  if (!Number.isSafeInteger(pollIntervalMs) || pollIntervalMs < 1) {
    throw new Error("Session cleanup pollIntervalMs must be a positive integer");
  }

  let stopped = false;
  let running = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let resolveIdle: (() => void) | undefined;

  const poll = async () => {
    if (stopped) return;
    running = true;
    try {
      const [sessions, attempts] = await Promise.all([
        deleteExpiredSessions(prisma, options),
        deleteExpiredConnectionAttempts(prisma, options),
      ]);
      const result = { sessionsDeleted: sessions.deleted, attemptsDeleted: attempts.deleted };
      if (result.sessionsDeleted + result.attemptsDeleted > 0) console.info("Expired authentication record cleanup batch", result);
    } catch (error) {
      console.error("Expired session cleanup worker failed", error);
    } finally {
      running = false;
      resolveIdle?.();
      resolveIdle = undefined;
      if (!stopped) {
        timer = setTimeout(() => void poll(), pollIntervalMs);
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
