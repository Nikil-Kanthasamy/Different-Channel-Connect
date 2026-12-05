import { randomUUID } from "node:crypto";

export interface RedisLeaseClient {
  set(key: string, value: string, ...args: Array<string | number>): Promise<string | null>;
  eval(script: string, numberOfKeys: number, ...args: Array<string | number>): Promise<unknown>;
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
  task: () => Promise<void>,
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
  const acquired = await redis.set(key, owner, "PX", ttlMs, "NX");
  if (acquired !== "OK") return false;

  let stopped = false;
  let leaseLost = false;
  let renewalTimer: ReturnType<typeof setTimeout> | undefined;
  let renewalInFlight = false;

  const renew = async () => {
    if (stopped || leaseLost || renewalInFlight) return;
    renewalInFlight = true;
    try {
      const result = await redis.eval(RENEW_SCRIPT, 1, key, owner, ttlMs);
      if (Number(result) !== 1) {
        leaseLost = true;
        options.onLeaseLost?.(new Error("Redis lease ownership was lost"));
      }
    } catch (error) {
      leaseLost = true;
      options.onLeaseLost?.(error);
    } finally {
      renewalInFlight = false;
      if (!stopped && !leaseLost) {
        renewalTimer = setTimeout(() => void renew(), renewEveryMs);
        renewalTimer.unref?.();
      }
    }
  };

  renewalTimer = setTimeout(() => void renew(), renewEveryMs);
  renewalTimer.unref?.();
  try {
    await task();
    return !leaseLost;
  } finally {
    stopped = true;
    if (renewalTimer) clearTimeout(renewalTimer);
    await redis.eval(RELEASE_SCRIPT, 1, key, owner);
  }
}
