export interface EmailSyncMetrics {
  cyclesStarted: number;
  cyclesCompleted: number;
  activeCycles: number;
  accountRunsConsidered: number;
  accountRunsWithoutError: number;
  accountRunFailures: number;
  lastCycleStartedAt: string | null;
  lastCycleCompletedAt: string | null;
  lastAccountFailureAt: string | null;
}

const metrics: EmailSyncMetrics = {
  cyclesStarted: 0,
  cyclesCompleted: 0,
  activeCycles: 0,
  accountRunsConsidered: 0,
  accountRunsWithoutError: 0,
  accountRunFailures: 0,
  lastCycleStartedAt: null,
  lastCycleCompletedAt: null,
  lastAccountFailureAt: null,
};

export function recordEmailSyncCycleStarted(now = new Date()): void {
  metrics.cyclesStarted += 1;
  metrics.activeCycles += 1;
  metrics.lastCycleStartedAt = now.toISOString();
}

export function recordEmailSyncCycleCompleted(now = new Date()): void {
  metrics.cyclesCompleted += 1;
  metrics.activeCycles = Math.max(0, metrics.activeCycles - 1);
  metrics.lastCycleCompletedAt = now.toISOString();
}

export function recordEmailSyncAccountConsidered(): void {
  metrics.accountRunsConsidered += 1;
}

export function recordEmailSyncAccountWithoutError(): void {
  metrics.accountRunsWithoutError += 1;
}

export function recordEmailSyncAccountRunFailure(now = new Date()): void {
  metrics.accountRunFailures += 1;
  metrics.lastAccountFailureAt = now.toISOString();
}

export function getEmailSyncMetrics(): EmailSyncMetrics {
  return { ...metrics };
}
