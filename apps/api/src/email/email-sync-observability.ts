export interface EmailSyncMetrics {
  cyclesStarted: number;
  cyclesCompleted: number;
  activeCycles: number;
  accountsAttempted: number;
  accountsSucceeded: number;
  accountsFailed: number;
  lastCycleStartedAt: string | null;
  lastCycleCompletedAt: string | null;
  lastAccountFailureAt: string | null;
}

const metrics: EmailSyncMetrics = {
  cyclesStarted: 0,
  cyclesCompleted: 0,
  activeCycles: 0,
  accountsAttempted: 0,
  accountsSucceeded: 0,
  accountsFailed: 0,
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

export function recordEmailSyncAccountAttempt(): void {
  metrics.accountsAttempted += 1;
}

export function recordEmailSyncAccountSucceeded(): void {
  metrics.accountsSucceeded += 1;
}

export function recordEmailSyncAccountFailed(now = new Date()): void {
  metrics.accountsFailed += 1;
  metrics.lastAccountFailureAt = now.toISOString();
}

export function getEmailSyncMetrics(): EmailSyncMetrics {
  return { ...metrics };
}
