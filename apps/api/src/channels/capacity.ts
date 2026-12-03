import { DEFAULT_MAX_ACCOUNTS_PER_PROVIDER_PER_AGENT, getProvider } from "./catalog.js";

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
  const configuredMaximum =
    input.configuredMaximum ?? DEFAULT_MAX_ACCOUNTS_PER_PROVIDER_PER_AGENT;
  const allowed =
    input.currentCount >= 0 &&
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
