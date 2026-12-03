import { createHmac } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { handleUnipileWebhook } from "./unipile-webhook.js";

type RecoveryOptions = {
  batchSize?: number;
  pollIntervalMs?: number;
  minimumAgeMs?: number;
  now?: () => Date;
};

function signStoredPayload(payload: unknown, secret: string, now: Date): { body: Buffer; signature: string } {
  const body = Buffer.from(JSON.stringify(payload));
  const timestamp = String(Math.floor(now.getTime() / 1000));
  const digest = createHmac("sha256", secret).update(timestamp + "." + body.toString("utf8")).digest("hex");
  return { body, signature: `t=${timestamp},v0=${digest}` };
}

/**
 * Retries durable Unipile receipts that have not reached processedAt.
 * Stored payloads are trusted database records; a fresh internal HMAC is
 * generated so the normal handler can apply its standard validation and
 * idempotent processing path.
 */
export async function recoverUnprocessedUnipileWebhooks(
  prisma: PrismaClient,
  options: RecoveryOptions = {},
): Promise<{ examined: number; recovered: number; failed: number }> {
  const secret = process.env.UNIPILE_WEBHOOK_SECRET;
  if (!secret) return { examined: 0, recovered: 0, failed: 0 };

  const batchSize = Math.min(Math.max(options.batchSize ?? 25, 1), 100);
  const minimumAgeMs = Math.max(options.minimumAgeMs ?? 30_000, 0);
  const now = (options.now ?? (() => new Date()))();
  const receipts = await prisma.providerEvent.findMany({
    where: { processedAt: null, receivedAt: { lt: new Date(now.getTime() - minimumAgeMs) } },
    orderBy: { receivedAt: "asc" },
    take: batchSize,
    select: { payload: true },
  });

  let recovered = 0;
  let failed = 0;
  for (const receipt of receipts) {
    try {
      const signed = signStoredPayload(receipt.payload, secret, now);
      await handleUnipileWebhook(prisma, signed.body, signed.signature);
      // A receipt without a linked account remains pending for a later poll.
      const payload = receipt.payload as { account_id?: unknown; account_provider?: unknown };
      if (typeof payload.account_id !== "string" || payload.account_id.length === 0) {
        recovered += 1;
        continue;
      }
      const provider = typeof payload.account_provider === "string" ? payload.account_provider.toUpperCase() : "";
      const account = await prisma.channelAccount.findFirst({
        where: { externalAccountId: payload.account_id, provider: provider === "IMAP" ? "IMAP_SMTP" : provider },
        select: { id: true },
      });
      const eventId = (receipt.payload as { id?: unknown }).id;
      const event = await prisma.providerEvent.findFirst({
        where: {
          provider: provider === "IMAP" ? "IMAP_SMTP" : provider,
          externalEventId: typeof eventId === "string" ? eventId : undefined,
        },
        select: { processedAt: true },
      });
      if (event?.processedAt) recovered += 1;
      else if (!account) failed += 1;
      else failed += 1;
    } catch {
      failed += 1;
    }
  }
  return { examined: receipts.length, recovered, failed };
}

/** Starts a non-overlapping polling loop and returns its shutdown function. */
export function startUnipileWebhookRecoveryWorker(
  prisma: PrismaClient,
  options: RecoveryOptions = {},
): () => void {
  const pollIntervalMs = Math.max(options.pollIntervalMs ?? 30_000, 5_000);
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const poll = async () => {
    if (stopped) return;
    try {
      const result = await recoverUnprocessedUnipileWebhooks(prisma, options);
      if (result.examined > 0) {
        console.info("Unipile webhook recovery batch", result);
      }
    } catch (error) {
      console.error("Unipile webhook recovery worker failed", error);
    } finally {
      if (!stopped) {
        timer = setTimeout(() => void poll(), pollIntervalMs);
        timer.unref?.();
      }
    }
  };

  void poll();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}
