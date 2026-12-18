import type { ProviderQuotaProvider } from "./provider-quota.js";

export type ProviderQuotaMetricOutcome =
  | "allowed"
  | "disabled"
  | "unconfigured"
  | "limited"
  | "shadow_limited"
  | "shadow_unavailable"
  | "unavailable"
  | "configuration_error";

export interface ProviderQuotaMetricsRedis {
  hincrby(key: string, field: string, increment: number): Promise<number>;
  expire(key: string, seconds: number): Promise<number>;
}

const METRIC_RETENTION_SECONDS = 90 * 24 * 60 * 60;

/** Stores low-cardinality daily counters; no tenant, account, or resource IDs enter metric keys. */
export function createProviderQuotaTelemetry(
  redis: ProviderQuotaMetricsRedis | undefined,
  clock: () => Date = () => new Date(),
) {
  return {
    async record(provider: ProviderQuotaProvider, operation: string, outcome: ProviderQuotaMetricOutcome): Promise<void> {
      if (!redis || !/^[a-z][a-z0-9_.-]{0,95}$/.test(operation)) return;
      const day = clock().toISOString().slice(0, 10);
      const key = "dcc:provider-quota:metrics:" + day + ":" + provider + ":" + operation;
      try {
        await redis.hincrby(key, outcome, 1);
        // Refresh retention on every write so a transient EXPIRE failure cannot leave a permanent key.
        await redis.expire(key, METRIC_RETENTION_SECONDS);
      } catch {
        // Metrics must never change the allow/deny decision made by the quota service.
        console.warn("Provider quota metrics unavailable", { provider, operation, outcome });
      }
    },
  };
}
