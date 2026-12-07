import type { PrismaClient } from "@prisma/client";

const DEFAULT_BATCH_SIZE = 500;
const DEFAULT_POLL_INTERVAL_MS = 60 * 60 * 1000;

export interface SessionCleanupOptions {
  batchSize?: number;
  pollIntervalMs?: number;
  now?: () => Date;
}

export async function deleteExpiredSessions(
  prisma: PrismaClient,
  options: Pick<SessionCleanupOptions, "batchSize" | "now"> = {},
): Promise<{ deleted: number; batches: number }> {
  const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 5_000) {
    throw new Error("Session cleanup batchSize must be an integer between 1 and 5000");
  }
  const now = (options.now ?? (() => new Date()))();
  let deleted = 0;
  let batches = 0;

  while (true) {
    const expired = await prisma.session.findMany({
      where: { expiresAt: { lte: now } },
      select: { id: true },
      orderBy: { expiresAt: "asc" },
      take: batchSize,
    });
    if (expired.length === 0) break;

    const result = await prisma.session.deleteMany({
      where: {
        id: { in: expired.map((session) => session.id) },
        expiresAt: { lte: now },
      },
    });
    deleted += result.count;
    batches += 1;
    if (expired.length < batchSize) break;
  }

  return { deleted, batches };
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
      const result = await deleteExpiredSessions(prisma, options);
      if (result.deleted > 0) console.info("Expired session cleanup batch", result);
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
