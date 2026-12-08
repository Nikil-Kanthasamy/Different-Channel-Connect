import { randomUUID } from "node:crypto";

export interface RedisLeaseClient {
  set(key: string, value: string, px: "PX", ttlMs: number, nx: "NX"): Promise<string | null>;
  eval(script: string, numberOfKeys: number, ...args: string[]): Promise<unknown>;
}

const RENEW_SCRIPT = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("PEXPIRE", KEYS[1], ARGV[2])
end
return 0
`;

const RELEASE_SCRIPT = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`;

export interface RedisLeaseOptions {
  ttlMs?: number;
  renewEveryMs?: number;
  keyPrefix?: string;
  onLeaseLost?: (error: unknown) => void;
}

/**
 * Executes work only while holding an owner-checked Redis lease.
 * Redis failures are propagated so callers can fail closed instead of running
 * uncoordinated work on multiple API replicas.
 */
export async function runWithRedisLease(
  redis: RedisLeaseClient,
  resourceId: string,
  task: (signal: AbortSignal) => Promise<void>,
  options: RedisLeaseOptions = {},
): Promise<boolean> {
  const ttlMs = options.ttlMs ?? 5 * 60_000;
  const renewEveryMs = options.renewEveryMs ?? Math.floor(ttlMs / 3);
  const keyPrefix = options.keyPrefix ?? "dcc:lease:";
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 3) throw new Error("Lease TTL must be at least 3ms");
  if (!Number.isSafeInteger(renewEveryMs) || renewEveryMs < 1 || renewEveryMs >= ttlMs) {
    throw new Error("Lease renewal interval must be positive and shorter than the TTL");
  }
  if (!resourceId || resourceId.length > 512) throw new Error("Invalid lease resource ID");

  const key = keyPrefix + resourceId;
  const owner = randomUUID();
  const abortController = new AbortController();
  const acquired = await redis.set(key, owner, "PX", ttlMs, "NX");
  if (acquired !== "OK") return false;

  let stopped = false;
  let leaseLost = false;
  const reportLeaseLost = (error: unknown) => {
    // Observability callbacks must never interfere with cancellation or lock cleanup.
    try {
      reportLeaseLost(error);
    } catch {
      // The lease remains lost even if an observer fails.
    }
  };
  let renewalTimer: ReturnType<typeof setTimeout> | undefined;
  let renewalInFlight = false;
  let renewalInFlightPromise: Promise<void> | undefined;

  const scheduleRenewal = () => {
    const pending = renew();
    renewalInFlightPromise = pending;
    void pending.finally(() => {
      if (renewalInFlightPromise === pending) renewalInFlightPromise = undefined;
    });
  };

  const renew = async () => {
    if (stopped || leaseLost || renewalInFlight) return;
    renewalInFlight = true;
    try {
      const result = await redis.eval(RENEW_SCRIPT, 1, key, owner, String(ttlMs));
      if (Number(result) !== 1) {
        leaseLost = true;
        const error = new Error("Redis lease ownership was lost");
        abortController.abort(error);
        options.onLeaseLost?.(error);
      }
    } catch (error) {
      leaseLost = true;
      abortController.abort(error);
      options.onLeaseLost?.(error);
    } finally {
      renewalInFlight = false;
      if (!stopped && !leaseLost) {
        renewalTimer = setTimeout(scheduleRenewal, renewEveryMs);
        renewalTimer.unref?.();
      }
    }
  };

  renewalTimer = setTimeout(scheduleRenewal, renewEveryMs);
  renewalTimer.unref?.();
  try {
    await task(abortController.signal);
    stopped = true;
    if (renewalTimer) clearTimeout(renewalTimer);
    // A renewal may already be in flight when the task finishes. Wait for its
    // result before reporting success, otherwise a concurrent lease loss can
    // be missed and the caller may count work as safely coordinated.
    await renewalInFlightPromise;
    return !leaseLost;
  } finally {
    stopped = true;
    if (renewalTimer) clearTimeout(renewalTimer);
    await renewalInFlightPromise;
    await redis.eval(RELEASE_SCRIPT, 1, key, owner);
  }
}
