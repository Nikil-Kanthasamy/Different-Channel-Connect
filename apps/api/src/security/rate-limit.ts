import type { RequestHandler } from "express";

type Bucket = { startedAt: number; count: number };

/** Use a default only when an operational limit is absent; malformed explicit values fail closed. */
export function configuredPositiveInteger(
  name: string,
  defaultValue: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  if (!Number.isSafeInteger(defaultValue) || defaultValue < 1) {
    throw new Error("defaultValue must be a positive safe integer");
  }
  const configured = env[name];
  if (configured === undefined) return defaultValue;
  if (!/^[0-9]+$/.test(configured)) return Number.NaN;
  const parsed = Number(configured);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : Number.NaN;
}

export class FixedWindowRateLimiter {
  private readonly buckets = new Map<string, Bucket>();
  private lastNow: number | undefined;

  constructor(
    private readonly windowMs: number,
    private readonly maxRequests: number,
    private readonly maxKeys = 10_000,
  ) {
    if (!Number.isSafeInteger(windowMs) || windowMs < 1) throw new Error("windowMs must be a positive integer");
    if (!Number.isSafeInteger(maxRequests) || maxRequests < 1) throw new Error("maxRequests must be a positive integer");
    if (!Number.isSafeInteger(maxKeys) || maxKeys < 1) throw new Error("maxKeys must be a positive integer");
  }

  consume(key: string, now = Date.now()): { allowed: boolean; remaining: number; retryAfterSeconds: number } {
    // Buckets are inserted in start-time order. On normal monotonic clocks,
    // prune only expired entries from the head instead of scanning the full map
    // on every request. A clock rollback takes the slower path to discard only
    // buckets whose start time is now in the future.
    if (this.lastNow !== undefined && now < this.lastNow) {
      for (const [entryKey, entry] of this.buckets) {
        if (now < entry.startedAt) this.buckets.delete(entryKey);
      }
    } else {
      while (true) {
        const oldest = this.buckets.entries().next().value as [string, Bucket] | undefined;
        if (!oldest || now - oldest[1].startedAt < this.windowMs) break;
        this.buckets.delete(oldest[0]);
      }
    }
    this.lastNow = now;

    let bucket = this.buckets.get(key);
    if (!bucket) {
      if (this.buckets.size >= this.maxKeys) {
        const oldest = this.buckets.values().next().value as Bucket | undefined;
        if (!oldest) throw new Error("Rate-limit bucket capacity invariant violated");
        return {
          allowed: false,
          remaining: 0,
          retryAfterSeconds: Math.max(1, Math.ceil((oldest.startedAt + this.windowMs - now) / 1000)),
        };
      }
      bucket = { startedAt: now, count: 0 };
      this.buckets.set(key, bucket);
    }

    if (bucket.count >= this.maxRequests) {
      return {
        allowed: false,
        remaining: 0,
        retryAfterSeconds: Math.max(1, Math.ceil((bucket.startedAt + this.windowMs - now) / 1000)),
      };
    }

    bucket.count += 1;
    return { allowed: true, remaining: this.maxRequests - bucket.count, retryAfterSeconds: 0 };
  }
}

export function createAuthRateLimit(options?: { windowMs?: number; maxRequests?: number }): RequestHandler {
  const limiter = new FixedWindowRateLimiter(
    options?.windowMs ?? 15 * 60 * 1000,
    options?.maxRequests ?? 10,
  );
  return (request, response, next) => {
    // request.ip honors forwarded headers only when Express trusts the configured proxy peer.
    const key = request.ip || request.socket.remoteAddress || "unknown";
    const decision = limiter.consume(key);
    response.setHeader("RateLimit-Limit", String(options?.maxRequests ?? 10));
    response.setHeader("RateLimit-Remaining", String(decision.remaining));
    if (!decision.allowed) {
      response.setHeader("Retry-After", String(decision.retryAfterSeconds));
      response.status(429).json({ error: "Too many authentication attempts. Please try again later." });
      return;
    }
    next();
  };
}

export interface RedisEvalClient {
  eval(script: string, numberOfKeys: number, ...args: Array<string | number>): Promise<unknown>;
}

export function createApiRateLimit(options?: { windowMs?: number; maxRequests?: number }): RequestHandler {
  const windowMs = options?.windowMs ?? 60_000;
  const maxRequests = options?.maxRequests ?? 300;
  const limiter = new FixedWindowRateLimiter(windowMs, maxRequests);
  return (request, response, next) => {
    const key = request.ip || request.socket.remoteAddress || "unknown";
    const decision = limiter.consume(key);
    response.setHeader("RateLimit-Limit", String(maxRequests));
    response.setHeader("RateLimit-Remaining", String(decision.remaining));
    if (!decision.allowed) {
      response.setHeader("Retry-After", String(decision.retryAfterSeconds));
      response.status(429).json({ error: "API request rate limit exceeded. Please retry later." });
      return;
    }
    next();
  };
}

const REDIS_FIXED_WINDOW_SCRIPT = `
local count = redis.call("INCR", KEYS[1])
if count == 1 then
  redis.call("PEXPIRE", KEYS[1], ARGV[1])
end
local ttl = redis.call("PTTL", KEYS[1])
return {count, ttl}
`;

export function createRedisApiRateLimit(
  redis: RedisEvalClient,
  options?: { windowMs?: number; maxRequests?: number; keyPrefix?: string },
): RequestHandler {
  const windowMs = options?.windowMs ?? 60_000;
  const maxRequests = options?.maxRequests ?? 300;
  const prefix = options?.keyPrefix ?? "dcc:rate-limit:api:";
  if (!Number.isSafeInteger(windowMs) || windowMs < 1) throw new Error("windowMs must be a positive integer");
  if (!Number.isSafeInteger(maxRequests) || maxRequests < 1) throw new Error("maxRequests must be a positive integer");
  return async (request, response, next) => {
    const address = request.ip || request.socket.remoteAddress || "unknown";
    try {
      const result = await redis.eval(REDIS_FIXED_WINDOW_SCRIPT, 1, prefix + address, windowMs);
      if (!Array.isArray(result) || result.length < 2) throw new Error("Unexpected Redis rate-limit response");
      const count = Number(result[0]);
      const ttl = Number(result[1]);
      if (!Number.isFinite(count) || !Number.isFinite(ttl)) throw new Error("Invalid Redis rate-limit response");
      response.setHeader("RateLimit-Limit", String(maxRequests));
      response.setHeader("RateLimit-Remaining", String(Math.max(0, maxRequests - count)));
      if (count > maxRequests) {
        response.setHeader("Retry-After", String(Math.max(1, Math.ceil(Math.max(0, ttl) / 1000))));
        response.status(429).json({ error: "API request rate limit exceeded. Please retry later." });
        return;
      }
      next();
    } catch {
      response.status(503).json({ error: "API request protection is temporarily unavailable" });
    }
  };
}

export function createTenantApiRateLimit(
  options?: { windowMs?: number; maxRequests?: number },
): RequestHandler {
  const windowMs = options?.windowMs ?? 60_000;
  const maxRequests = options?.maxRequests ?? 600;
  const limiter = new FixedWindowRateLimiter(windowMs, maxRequests);
  return (request, response, next) => {
    const tenantId = request.auth?.tenantId;
    if (!tenantId) {
      response.status(401).json({ error: "Authentication required" });
      return;
    }
    const decision = limiter.consume(tenantId);
    response.setHeader("RateLimit-Tenant-Limit", String(maxRequests));
    response.setHeader("RateLimit-Tenant-Remaining", String(decision.remaining));
    if (!decision.allowed) {
      response.setHeader("Retry-After", String(decision.retryAfterSeconds));
      response.status(429).json({ error: "Tenant API request rate limit exceeded. Please retry later." });
      return;
    }
    next();
  };
}

export function createRedisTenantApiRateLimit(
  redis: RedisEvalClient,
  options?: { windowMs?: number; maxRequests?: number; keyPrefix?: string },
): RequestHandler {
  const windowMs = options?.windowMs ?? 60_000;
  const maxRequests = options?.maxRequests ?? 600;
  const prefix = options?.keyPrefix ?? "dcc:rate-limit:tenant:";
  if (!Number.isSafeInteger(windowMs) || windowMs < 1) throw new Error("windowMs must be a positive integer");
  if (!Number.isSafeInteger(maxRequests) || maxRequests < 1) throw new Error("maxRequests must be a positive integer");
  return async (request, response, next) => {
    const tenantId = request.auth?.tenantId;
    if (!tenantId) {
      response.status(401).json({ error: "Authentication required" });
      return;
    }
    try {
      const result = await redis.eval(REDIS_FIXED_WINDOW_SCRIPT, 1, prefix + tenantId, windowMs);
      if (!Array.isArray(result) || result.length < 2) throw new Error("Unexpected Redis rate-limit response");
      const count = Number(result[0]);
      const ttl = Number(result[1]);
      if (!Number.isFinite(count) || !Number.isFinite(ttl)) throw new Error("Invalid Redis rate-limit response");
      response.setHeader("RateLimit-Tenant-Limit", String(maxRequests));
      response.setHeader("RateLimit-Tenant-Remaining", String(Math.max(0, maxRequests - count)));
      if (count > maxRequests) {
        response.setHeader("Retry-After", String(Math.max(1, Math.ceil(Math.max(0, ttl) / 1000))));
        response.status(429).json({ error: "Tenant API request rate limit exceeded. Please retry later." });
        return;
      }
      next();
    } catch {
      response.status(503).json({ error: "Tenant API rate protection is temporarily unavailable" });
    }
  };
}

export function createRedisAuthRateLimit(
  redis: RedisEvalClient,
  options?: { windowMs?: number; maxRequests?: number; keyPrefix?: string },
): RequestHandler {
  const windowMs = options?.windowMs ?? 15 * 60 * 1000;
  const maxRequests = options?.maxRequests ?? 10;
  const prefix = options?.keyPrefix ?? "dcc:rate-limit:auth:";
  if (!Number.isSafeInteger(windowMs) || windowMs < 1) throw new Error("windowMs must be a positive integer");
  if (!Number.isSafeInteger(maxRequests) || maxRequests < 1) throw new Error("maxRequests must be a positive integer");

  return async (request, response, next) => {
    const address = request.ip || request.socket.remoteAddress || "unknown";
    try {
      const result = await redis.eval(REDIS_FIXED_WINDOW_SCRIPT, 1, prefix + address, windowMs);
      if (!Array.isArray(result) || result.length < 2) throw new Error("Unexpected Redis rate-limit response");
      const count = Number(result[0]);
      const ttl = Number(result[1]);
      if (!Number.isFinite(count) || !Number.isFinite(ttl)) throw new Error("Invalid Redis rate-limit response");
      const remaining = Math.max(0, maxRequests - count);
      response.setHeader("RateLimit-Limit", String(maxRequests));
      response.setHeader("RateLimit-Remaining", String(remaining));
      if (count > maxRequests) {
        const retryAfter = Math.max(1, Math.ceil(Math.max(0, ttl) / 1000));
        response.setHeader("Retry-After", String(retryAfter));
        response.status(429).json({ error: "Too many authentication attempts. Please try again later." });
        return;
      }
      next();
    } catch {
      // Fail closed: when shared limiting is configured but unavailable, do not silently
      // downgrade to per-process counters that can be bypassed across API instances.
      response.status(503).json({ error: "Authentication protection is temporarily unavailable" });
    }
  };
}
