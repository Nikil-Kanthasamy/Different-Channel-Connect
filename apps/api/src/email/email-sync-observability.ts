export interface EmailSyncMetrics {
  cyclesStarted: number;
  cyclesCompleted: number;
  activeCycles: number;
  accountRunsConsidered: number;
  accountRunsWithoutError: number;
  accountRunFailures: number;
  accountRunsSkippedByLease: number;
  cyclesFailed: number;
  lastCycleStartedAt: string | null;
  lastCycleCompletedAt: string | null;
  lastAccountFailureAt: string | null;
  lastCycleFailureAt: string | null;
}

export interface EmailSyncMetricsSnapshot extends EmailSyncMetrics {
  telemetryScope: "process_local" | "redis_shared";
  telemetryWriteFailures: number;
}

export interface RedisEmailSyncTelemetryClient {
  hincrby(key: string, field: string, increment: number): Promise<number>;
  eval(script: string, numberOfKeys: number, ...args: string[]): Promise<unknown>;
  hgetall(key: string): Promise<Record<string, string>>;
}

const TELEMETRY_KEY = "dcc:metrics:email-sync:v1";
const SET_LATEST_TIMESTAMP_SCRIPT = `
local current = redis.call("HGET", KEYS[1], ARGV[1])
if (not current) or (current < ARGV[2]) then
  return redis.call("HSET", KEYS[1], ARGV[1], ARGV[2])
end
return 0
`;
const metrics: EmailSyncMetrics = {
  cyclesStarted: 0,
  cyclesCompleted: 0,
  activeCycles: 0,
  accountRunsConsidered: 0,
  accountRunsWithoutError: 0,
  accountRunFailures: 0,
  accountRunsSkippedByLease: 0,
  cyclesFailed: 0,
  lastCycleStartedAt: null,
  lastCycleCompletedAt: null,
  lastAccountFailureAt: null,
  lastCycleFailureAt: null,
};
let redisTelemetry: RedisEmailSyncTelemetryClient | undefined;
let telemetryWriteFailures = 0;

export function configureRedisEmailSyncTelemetry(client?: RedisEmailSyncTelemetryClient): void {
  redisTelemetry = client;
}

function recordCounter(field: keyof Pick<EmailSyncMetrics,
  "cyclesStarted" | "cyclesCompleted" | "accountRunsConsidered" |
  "accountRunsWithoutError" | "accountRunFailures" |
  "accountRunsSkippedByLease" | "cyclesFailed"
>, timestampField?: keyof Pick<EmailSyncMetrics,
  "lastCycleStartedAt" | "lastCycleCompletedAt" | "lastAccountFailureAt" | "lastCycleFailureAt"
>, timestamp?: string): void {
  if (!redisTelemetry) return;
  const client = redisTelemetry;
  // Defer invocation so even a client wrapper that throws synchronously is
  // contained by the same best-effort handler as rejected Redis calls.
  const writes: Promise<unknown>[] = [
    Promise.resolve().then(() => client.hincrby(TELEMETRY_KEY, field, 1)),
  ];
  if (timestampField && timestamp) {
    writes.push(Promise.resolve().then(() =>
      client.eval(SET_LATEST_TIMESTAMP_SCRIPT, 1, TELEMETRY_KEY, timestampField, timestamp),
    ));
  }
  void Promise.all(writes).catch(() => { telemetryWriteFailures += 1; });
}

function applyTimestamp(field: keyof Pick<EmailSyncMetrics,
  "lastCycleStartedAt" | "lastCycleCompletedAt" | "lastAccountFailureAt" | "lastCycleFailureAt"
>, now: Date): string {
  const value = now.toISOString();
  metrics[field] = value;
  return value;
}

export function recordEmailSyncCycleStarted(now = new Date()): void {
  metrics.cyclesStarted += 1;
  metrics.activeCycles += 1;
  recordCounter("cyclesStarted", "lastCycleStartedAt", applyTimestamp("lastCycleStartedAt", now));
}

export function recordEmailSyncCycleCompleted(now = new Date()): void {
  metrics.cyclesCompleted += 1;
  metrics.activeCycles = Math.max(0, metrics.activeCycles - 1);
  recordCounter("cyclesCompleted", "lastCycleCompletedAt", applyTimestamp("lastCycleCompletedAt", now));
}

export function recordEmailSyncCycleFailure(now = new Date()): void {
  metrics.cyclesFailed += 1;
  recordCounter("cyclesFailed", "lastCycleFailureAt", applyTimestamp("lastCycleFailureAt", now));
}

export function recordEmailSyncAccountSkippedByLease(): void {
  metrics.accountRunsSkippedByLease += 1;
  recordCounter("accountRunsSkippedByLease");
}

export function recordEmailSyncAccountConsidered(): void {
  metrics.accountRunsConsidered += 1;
  recordCounter("accountRunsConsidered");
}

export function recordEmailSyncAccountWithoutError(): void {
  metrics.accountRunsWithoutError += 1;
  recordCounter("accountRunsWithoutError");
}

export function recordEmailSyncAccountRunFailure(now = new Date()): void {
  metrics.accountRunFailures += 1;
  recordCounter("accountRunFailures", "lastAccountFailureAt", applyTimestamp("lastAccountFailureAt", now));
}

export function getEmailSyncMetrics(): EmailSyncMetrics {
  return { ...metrics };
}

/**
 * Returns Redis-backed cumulative counters when configured. The active-cycle
 * gauge and telemetry-write failure count remain process-local because a
 * crashed replica cannot reliably decrement a shared gauge.
 */
export async function getEmailSyncMetricsSnapshot(): Promise<EmailSyncMetricsSnapshot> {
  if (!redisTelemetry) {
    return { ...metrics, telemetryScope: "process_local", telemetryWriteFailures };
  }
  try {
    const shared = await redisTelemetry.hgetall(TELEMETRY_KEY);
    const numberFields = [
      "cyclesStarted", "cyclesCompleted", "accountRunsConsidered",
      "accountRunsWithoutError", "accountRunFailures",
      "accountRunsSkippedByLease", "cyclesFailed",
    ] as const;
    const timestampFields = [
      "lastCycleStartedAt", "lastCycleCompletedAt",
      "lastAccountFailureAt", "lastCycleFailureAt",
    ] as const;
    const snapshot: EmailSyncMetricsSnapshot = {
      ...metrics,
      telemetryScope: "redis_shared",
      telemetryWriteFailures,
    };
    for (const field of numberFields) {
      const parsed = Number(shared[field]);
      snapshot[field] = Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
    }
    for (const field of timestampFields) snapshot[field] = shared[field] || null;
    return snapshot;
  } catch {
    telemetryWriteFailures += 1;
    return { ...metrics, telemetryScope: "process_local", telemetryWriteFailures };
  }
}
