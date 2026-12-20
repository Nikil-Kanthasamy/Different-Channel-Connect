import { createHmac } from "node:crypto";
import { PrismaClient, Provider } from "@prisma/client";
import { runWithRedisLease, type RedisLeaseClient } from "../email/distributed-lease.js";
import { handleUnipileWebhook, resolveUnipileProvider } from "./unipile-webhook.js";

type RecoveryOptions = {
  batchSize?: number;
  pollIntervalMs?: number;
  minimumAgeMs?: number;
  now?: () => Date;
  leaseClient?: RedisLeaseClient;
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
  const where = {
    processedAt: null,
    receivedAt: { lt: new Date(now.getTime() - minimumAgeMs) },
    provider: {
      in: [Provider.WHATSAPP, Provider.INSTAGRAM, Provider.LINKEDIN, Provider.TELEGRAM, Provider.IMAP_SMTP],
    },
    // ProviderEvent is shared by native and Unipile integrations. Native
    // WhatsApp/Instagram/Telegram receipts have their own recovery workers;
    // selecting them here would repeatedly consume the Unipile batch without
    // ever passing their provider-specific payloads to the Unipile handler.
    eventType: {
      notIn: [
        "message.received",
        "message.status",
        "message.reaction_added",
        "message.reaction_removed",
        "message.edited",
        "callback_query.received",
      ],
    },
  };
  const dueCount = await prisma.providerEvent.count({ where });
  if (dueCount === 0) return { examined: 0, recovered: 0, failed: 0 };
  const pollIntervalMs = Math.max(options.pollIntervalMs ?? 30_000, 5_000);
  // Rotate through pending receipts so a repeatedly failing oldest batch cannot starve later events.
  const offset = dueCount > batchSize
    ? (Math.floor(now.getTime() / pollIntervalMs) * batchSize) % dueCount
    : 0;
  const receipts = await prisma.providerEvent.findMany({
    where,
    orderBy: [{ receivedAt: "asc" }, { id: "asc" }],
    skip: offset,
    take: batchSize,
    select: { id: true, provider: true, externalEventId: true, payload: true },
  });

  let recovered = 0;
  let failed = 0;
  for (const receipt of receipts) {
    try {
      // The normal webhook verifier enforces a five-minute timestamp window; sign with wall-clock time, not the injected query clock.
      const storedPayload = receipt.payload;
      if (typeof storedPayload !== "object" || storedPayload === null || Array.isArray(storedPayload)) {
        throw new Error("Stored Unipile webhook payload is invalid");
      }
      const payload = { ...(storedPayload as Record<string, unknown>) };
      const providerName = typeof payload.account_provider === "string" ? payload.account_provider : undefined;
      const resolvedProvider = resolveUnipileProvider(providerName);
      if (resolvedProvider !== receipt.provider) throw new Error("Stored Unipile provider does not match its receipt");
      if (typeof payload.id === "string" && payload.id !== receipt.externalEventId) {
        throw new Error("Stored Unipile event ID does not match its receipt");
      }
      // Inject the persisted id for legacy receipts without a provider event id. This preserves the original idempotency key.
      if (typeof payload.id !== "string") payload.id = receipt.externalEventId;
      const signed = signStoredPayload(payload, secret, new Date());
      await handleUnipileWebhook(prisma, signed.body, signed.signature);
      const current = await prisma.providerEvent.findUnique({
        where: { provider_externalEventId: { provider: resolvedProvider, externalEventId: receipt.externalEventId } },
        select: { processedAt: true },
      });
      if (current?.processedAt) recovered += 1;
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
): () => Promise<void> {
  const pollIntervalMs = Math.max(options.pollIntervalMs ?? 30_000, 5_000);
  let stopped = false;
  let polling = false;
  let resolveIdle: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const poll = async () => {
    if (stopped) return;
    polling = true;
    try {
      const recover = async () => {
        const result = await recoverUnprocessedUnipileWebhooks(prisma, options);
        if (result.examined > 0) console.info("Unipile webhook recovery batch", result);
      };
      if (options.leaseClient) {
        await runWithRedisLease(options.leaseClient, "webhook-recovery:unipile", recover);
      } else {
        await recover();
      }
    } catch (error) {
      console.error("Unipile webhook recovery worker failed", error);
    } finally {
      polling = false;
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
    if (polling) await new Promise<void>((resolve) => { resolveIdle = resolve; });
  };
}
