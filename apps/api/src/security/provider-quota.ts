import { createHash } from "node:crypto";

export type ProviderQuotaProvider =
  | "gmail"
  | "microsoft_graph"
  | "whatsapp"
  | "instagram"
  | "telegram"
  | "linkedin"
  | "unipile"
  | "imap"
  | "smtp";

export type ProviderQuotaScope = "application" | "tenant" | "account" | "resource";
export type ProviderQuotaMode = "enforce" | "shadow";

export interface ProviderQuotaDimension {
  scope: ProviderQuotaScope;
  limit: number;
  windowMs: number;
  /** Provider-defined units consumed by one operation. Defaults to one request. */
  cost: number;
  /** Shared budget name; use the same bucket across operations that share a provider quota. */
  bucket: string;
}

export interface ProviderQuotaPolicy {
  provider: ProviderQuotaProvider;
  operation: string;
  enabled: boolean;
  dimensions: ProviderQuotaDimension[];
}

export interface ProviderQuotaIdentity {
  application?: string;
  tenant?: string;
  account?: string;
  resource?: string;
}

export interface ProviderQuotaRedisClient {
  eval(script: string, numberOfKeys: number, ...args: Array<string | number>): Promise<unknown>;
}

export type ProviderQuotaDecision =
  | { status: "unconfigured" | "disabled" }
  | { status: "allowed" }
  | { status: "limited" | "shadow_limited"; scope: ProviderQuotaScope; retryAfterMs: number }
  | { status: "shadow_unavailable" }
  | { status: "configuration_error"; message: string };

/** Decision shape exposed to adapter gates after configuration errors are normalized. */
export type ProviderQuotaGateDecision = Exclude<ProviderQuotaDecision, { status: "configuration_error"; message: string }>;

const PROVIDERS = new Set<ProviderQuotaProvider>([
  "gmail", "microsoft_graph", "whatsapp", "instagram", "telegram", "linkedin", "unipile", "imap", "smtp",
]);
const SCOPES = new Set<ProviderQuotaScope>(["application", "tenant", "account", "resource"]);
const MAX_QUOTA_WINDOW_MS = 366 * 24 * 60 * 60 * 1000;

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** Parse explicit operator policy only. Missing configuration never creates an implicit provider limit. */
export function parseProviderQuotaPolicies(serialized: string): ProviderQuotaPolicy[] {
  if (serialized.length > 65_536) throw new Error("PROVIDER_QUOTA_POLICIES_JSON exceeds 64 KiB");
  let parsed: unknown;
  try {
    parsed = JSON.parse(serialized);
  } catch {
    throw new Error("PROVIDER_QUOTA_POLICIES must be valid JSON");
  }
  if (!Array.isArray(parsed)) throw new Error("PROVIDER_QUOTA_POLICIES must be a JSON array");

  const seen = new Set<string>();
  const sharedBuckets = new Map<string, { limit: number; windowMs: number }>();
  return parsed.map((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`Provider quota policy ${index} must be an object`);
    }
    const value = entry as Record<string, unknown>;
    if (typeof value.provider !== "string" || !PROVIDERS.has(value.provider as ProviderQuotaProvider)) {
      throw new Error(`Provider quota policy ${index} has an unsupported provider`);
    }
    if (typeof value.operation !== "string" || !/^[a-z][a-z0-9_.-]{0,79}$/.test(value.operation)) {
      throw new Error(`Provider quota policy ${index} has an invalid operation`);
    }
    if (typeof value.enabled !== "boolean") {
      throw new Error(`Provider quota policy ${index} must explicitly set enabled`);
    }
    const identity = value.provider + ":" + value.operation;
    if (seen.has(identity)) throw new Error(`Duplicate provider quota policy: ${identity}`);
    seen.add(identity);
    if (!Array.isArray(value.dimensions) || value.dimensions.length < 1 || value.dimensions.length > 4) {
      throw new Error(`Provider quota policy ${identity} must define between one and four dimensions`);
    }
    const dimensionScopes = new Set<string>();
    const dimensions = value.dimensions.map((raw, dimensionIndex): ProviderQuotaDimension => {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new Error(`Provider quota policy ${identity} dimension ${dimensionIndex} must be an object`);
      }
      const dimension = raw as Record<string, unknown>;
      if (typeof dimension.scope !== "string" || !SCOPES.has(dimension.scope as ProviderQuotaScope)) {
        throw new Error(`Provider quota policy ${identity} has an unsupported scope`);
      }
      if (dimensionScopes.has(dimension.scope)) throw new Error(`Provider quota policy ${identity} repeats scope ${dimension.scope}`);
      dimensionScopes.add(dimension.scope);
      if (!positiveInteger(dimension.limit) || !positiveInteger(dimension.windowMs) || dimension.windowMs > MAX_QUOTA_WINDOW_MS) {
        throw new Error(`Provider quota policy ${identity} requires positive integer limit and windowMs values`);
      }
      const cost = dimension.cost === undefined ? 1 : dimension.cost;
      const bucket = dimension.bucket === undefined ? value.operation : dimension.bucket;
      if (typeof bucket !== "string" || !/^[a-z][a-z0-9_.-]{0,79}$/.test(bucket)) {
        throw new Error(`Provider quota policy ${identity} has an invalid shared bucket`);
      }
      const sharedBucketKey = value.provider + ":" + bucket + ":" + dimension.scope;
      const existingBucket = sharedBuckets.get(sharedBucketKey);
      if (existingBucket && (existingBucket.limit !== dimension.limit || existingBucket.windowMs !== dimension.windowMs)) {
        throw new Error(`Provider quota shared bucket ${sharedBucketKey} has inconsistent limits or windows`);
      }
      sharedBuckets.set(sharedBucketKey, { limit: dimension.limit as number, windowMs: dimension.windowMs as number });
      if (!positiveInteger(cost) || cost > dimension.limit) {
        throw new Error(`Provider quota policy ${identity} has an invalid operation cost`);
      }
      return { scope: dimension.scope as ProviderQuotaScope, limit: dimension.limit, windowMs: dimension.windowMs, cost, bucket };
    });
    return {
      provider: value.provider as ProviderQuotaProvider,
      operation: value.operation,
      enabled: value.enabled,
      dimensions,
    };
  });
}

const REDIS_PROVIDER_QUOTA_SCRIPT = `
local time = redis.call("TIME")
local now = (tonumber(time[1]) * 1000) + math.floor(tonumber(time[2]) / 1000)
local count = #KEYS
local retryAfter = 0
local limitedIndex = 0

for i = 1, count do
  local offset = ((i - 1) * 3)
  local windowMs = tonumber(ARGV[offset + 1])
  local limit = tonumber(ARGV[offset + 2])
  local cost = tonumber(ARGV[offset + 3])
  local windowStart = math.floor(now / windowMs) * windowMs
  local elapsed = now - windowStart
  local currentKey = KEYS[i] .. ":" .. tostring(windowStart)
  local previousKey = KEYS[i] .. ":" .. tostring(windowStart - windowMs)
  local current = tonumber(redis.call("GET", currentKey) or "0")
  local previous = tonumber(redis.call("GET", previousKey) or "0")
  local effective = current + (previous * (windowMs - elapsed) / windowMs)
  if effective + cost > limit then
    local remaining = limit - current - cost
    local waitMs = windowMs - elapsed
    if remaining > 0 and previous > 0 then
      local retainedFraction = remaining / previous
      waitMs = windowMs - elapsed - (windowMs * retainedFraction)
    elseif current > 0 then
      local retainedFraction = math.max(0, math.min(1, (limit - cost) / current))
      waitMs = (windowMs - elapsed) + (windowMs * (1 - retainedFraction))
    elseif previous > 0 then
      -- With no current usage and a full-limit request, the previous bucket
      -- remains visible throughout the next window and must decay to zero.
      waitMs = (windowMs - elapsed) + windowMs
    end
    if waitMs > retryAfter then
      retryAfter = math.max(1, math.ceil(waitMs))
      limitedIndex = i
    end
  end
end

if limitedIndex > 0 then
  local shadow = tonumber(ARGV[count * 3 + 1]) or 0
  if shadow == 1 then
    for i = 1, count do
      local offset = ((i - 1) * 3)
      local windowMs = tonumber(ARGV[offset + 1])
      local cost = tonumber(ARGV[offset + 3])
      local windowStart = math.floor(now / windowMs) * windowMs
      local currentKey = KEYS[i] .. ":" .. tostring(windowStart)
      redis.call("INCRBY", currentKey, cost)
      redis.call("PEXPIRE", currentKey, math.max(windowMs * 2, 1000))
    end
  end
  return {0, limitedIndex, retryAfter}
end

for i = 1, count do
  local offset = ((i - 1) * 3)
  local windowMs = tonumber(ARGV[offset + 1])
  local cost = tonumber(ARGV[offset + 3])
  local windowStart = math.floor(now / windowMs) * windowMs
  local currentKey = KEYS[i] .. ":" .. tostring(windowStart)
  redis.call("INCRBY", currentKey, cost)
  redis.call("PEXPIRE", currentKey, math.max(windowMs * 2, 1000))
end

return {1, 0, 0}
`;

/**
 * Atomically consumes every configured scope in Redis. In shadow mode, denied
 * attempts are still counted so observed usage reflects real traffic.
 * Redis errors intentionally propagate so callers can fail closed.
 */
export async function consumeProviderQuota(input: {
  redis: ProviderQuotaRedisClient;
  policy: ProviderQuotaPolicy | undefined;
  identity: ProviderQuotaIdentity;
  keyPrefix?: string;
  shadow?: boolean;
}): Promise<ProviderQuotaDecision> {
  const { policy } = input;
  if (!policy) return { status: "unconfigured" };
  if (!policy.enabled) return { status: "disabled" };

  const prefix = input.keyPrefix ?? "dcc:provider-quota:";
  const keys: string[] = [];
  const args: Array<string | number> = [];
  for (const dimension of policy.dimensions) {
    const rawIdentity = input.identity[dimension.scope];
    if (typeof rawIdentity !== "string" || rawIdentity.trim().length === 0) {
      return { status: "configuration_error", message: `Missing identity for ${dimension.scope} quota scope` };
    }
    const digest = createHash("sha256").update(rawIdentity).digest("hex");
    keys.push(prefix + "{" + policy.provider + "}:" + dimension.bucket + ":" + dimension.scope + ":" + digest);
    args.push(dimension.windowMs, dimension.limit, dimension.cost);
  }

  args.push(input.shadow ? 1 : 0);
  const result = await input.redis.eval(REDIS_PROVIDER_QUOTA_SCRIPT, keys.length, ...keys, ...args);
  if (!Array.isArray(result) || result.length < 3) throw new Error("Unexpected Redis provider quota response");
  const allowed = Number(result[0]);
  const limitedIndex = Number(result[1]);
  const retryAfterMs = Number(result[2]);
  if (![allowed, limitedIndex, retryAfterMs].every(Number.isFinite)) {
    throw new Error("Invalid Redis provider quota response");
  }
  if (allowed === 1) return { status: "allowed" };
  if (allowed !== 0 || !Number.isInteger(limitedIndex) || limitedIndex < 1 || limitedIndex > policy.dimensions.length || retryAfterMs < 0) {
    throw new Error("Invalid Redis provider quota decision");
  }
  const limitedDimension = policy.dimensions[limitedIndex - 1];
  if (!limitedDimension) throw new Error("Invalid Redis provider quota dimension index");
  return {
    status: input.shadow ? "shadow_limited" : "limited",
    scope: limitedDimension.scope,
    retryAfterMs,
  };
}


export interface ProviderQuotaService {
  configuredPolicyCount: number;
  mode: ProviderQuotaMode;
  requiresScope(provider: ProviderQuotaProvider, scope: ProviderQuotaScope): boolean;
  consume(
    provider: ProviderQuotaProvider,
    operation: string,
    identity: ProviderQuotaIdentity,
  ): Promise<ProviderQuotaDecision>;
}

/**
 * Loads explicit operator policy and creates the shared quota service.
 * Enabled policies require Redis at startup; no guessed defaults are added.
 */
export function parseProviderQuotaMode(value: string | undefined): ProviderQuotaMode {
  const mode = value?.trim().toLowerCase() || "enforce";
  if (mode !== "enforce" && mode !== "shadow") throw new Error("PROVIDER_QUOTA_MODE must be either enforce or shadow");
  return mode;
}

export function createProviderQuotaService(
  redis: ProviderQuotaRedisClient | undefined,
  serializedPolicies: string | undefined,
  mode: ProviderQuotaMode = "enforce",
): ProviderQuotaService {
  const serialized = serializedPolicies?.trim();
  const policies = serialized ? parseProviderQuotaPolicies(serialized) : [];
  const enabledPolicies = policies.filter((policy) => policy.enabled);
  if (enabledPolicies.length > 0 && !redis) {
    throw new Error("REDIS_URL is required when enabled provider quota policies are configured");
  }
  const registry = new Map(policies.map((policy) => [policy.provider + ":" + policy.operation, policy]));
  return {
    configuredPolicyCount: enabledPolicies.length,
    mode,
    requiresScope(provider, scope) {
      return enabledPolicies.some((policy) => policy.provider === provider && policy.dimensions.some((dimension) => dimension.scope === scope));
    },
    async consume(provider, operation, identity) {
      const policy = registry.get(provider + ":" + operation);
      if (!policy) return { status: "unconfigured" };
      if (!policy.enabled) return { status: "disabled" };
      if (!redis) throw new Error("Provider quota Redis client is unavailable");
      return consumeProviderQuota({ redis, policy, identity, shadow: mode === "shadow" });
    },
  };
}


/** Raised when quota enforcement cannot safely decide whether a provider request may proceed. */
export class ProviderQuotaUnavailableError extends Error {
  constructor(provider: ProviderQuotaProvider) {
    super(provider + " provider quota service is unavailable");
    this.name = "ProviderQuotaUnavailableError";
  }
}

/** Convert Redis failures and incomplete configured identities into a typed fail-closed result. */
export async function consumeProviderQuotaFailClosed(
  service: ProviderQuotaService,
  provider: ProviderQuotaProvider,
  operation: string,
  identity: ProviderQuotaIdentity,
): Promise<ProviderQuotaDecision> {
  let decision: ProviderQuotaDecision;
  try {
    decision = await service.consume(provider, operation, identity);
  } catch {
    throw new ProviderQuotaUnavailableError(provider);
  }
  if (decision.status === "configuration_error") throw new ProviderQuotaUnavailableError(provider);
  return decision;
}


/**
 * Gate behavior follows rollout mode: enforce fails closed, while shadow never
 * blocks provider traffic when Redis or an identity is temporarily unavailable.
 * Shadow failures are warned without emitting raw tenant/account/resource IDs.
 */
export async function consumeProviderQuotaForGate(
  service: ProviderQuotaService,
  provider: ProviderQuotaProvider,
  operation: string,
  identity: ProviderQuotaIdentity,
): Promise<ProviderQuotaGateDecision> {
  try {
    const decision = await service.consume(provider, operation, identity);
    if (decision.status === "configuration_error" && service.mode === "shadow") {
      console.warn("Provider quota shadow evaluation skipped because a configured identity is missing", { provider, operation });
      return { status: "shadow_unavailable" };
    }
    if (decision.status === "configuration_error") throw new ProviderQuotaUnavailableError(provider);
    return decision;
  } catch (error) {
    if (service.mode === "shadow") {
      console.warn("Provider quota shadow evaluation unavailable; allowing provider request", { provider, operation });
      return { status: "shadow_unavailable" };
    }
    if (error instanceof ProviderQuotaUnavailableError) throw error;
    throw new ProviderQuotaUnavailableError(provider);
  }
}
