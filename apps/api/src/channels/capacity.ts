import { DEFAULT_MAX_ACCOUNTS_PER_PROVIDER_PER_AGENT, getProvider } from "./catalog.js";

/** Preserves the default only when the setting is absent; malformed explicit values fail closed. */
export function configuredProviderAccountMaximum(env: NodeJS.ProcessEnv = process.env): number {
  const configured = env.MAX_ACCOUNTS_PER_PROVIDER_PER_AGENT;
  if (configured === undefined) return DEFAULT_MAX_ACCOUNTS_PER_PROVIDER_PER_AGENT;
  return /^[0-9]+$/.test(configured) ? Number(configured) : Number.NaN;
}

export class ProviderAccountCapacityError extends Error {
  constructor() {
    super("Provider account capacity reached");
    this.name = "ProviderAccountCapacityError";
  }
}

export interface CapacityDecision {
  allowed: boolean;
  providerId: string;
  minimumSupportedAccounts: number;
  configuredMaximum: number;
  currentCount: number;
  requestedCount: number;
  remainingAfterRequest: number;
}

export function evaluateAccountCapacity(input: {
  providerId: string;
  currentCount: number;
  requestedCount?: number;
  configuredMaximum?: number;
}): CapacityDecision | undefined {
  const provider = getProvider(input.providerId);
  if (!provider) return undefined;

  const requestedCount = input.requestedCount ?? 1;
  const requestedMaximum =
    input.configuredMaximum ?? DEFAULT_MAX_ACCOUNTS_PER_PROVIDER_PER_AGENT;
  // Treat malformed environment/config values as zero capacity. In particular,
  // Infinity must never turn a typo in MAX_ACCOUNTS_PER_PROVIDER_PER_AGENT
  // into an unbounded account-creation allowance.
  const configuredMaximum =
    Number.isSafeInteger(requestedMaximum) && requestedMaximum > 0
      ? requestedMaximum
      : 0;
  const allowed =
    Number.isSafeInteger(input.currentCount) &&
    input.currentCount >= 0 &&
    Number.isSafeInteger(requestedCount) &&
    requestedCount > 0 &&
    configuredMaximum >= provider.minimumAccountsPerAgent &&
    input.currentCount + requestedCount <= configuredMaximum;

  return {
    allowed,
    providerId: provider.id,
    minimumSupportedAccounts: provider.minimumAccountsPerAgent,
    configuredMaximum,
    currentCount: input.currentCount,
    requestedCount,
    remainingAfterRequest: Math.max(
      0,
      configuredMaximum - input.currentCount - requestedCount,
    ),
  };
}
