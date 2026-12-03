import type { ConnectedAccount, ProviderAdapter } from "./adapter.js";
import type { Capability, ProviderId } from "./catalog.js";
import { UnipileMessagingAdapter } from "./unipile-adapter.js";

export type MessagingAdapterFactory = (
  account: ConnectedAccount,
  capabilities: readonly Capability[],
) => ProviderAdapter;

export interface MessagingAdapterRegistry {
  get(
    provider: ProviderId,
    account: ConnectedAccount,
    capabilities: readonly Capability[],
  ): ProviderAdapter | undefined;
}

/**
 * Keeps route handlers independent from provider SDKs and hosted-connection vendors.
 * Native provider adapters can replace individual factories without changing API routes.
 */
export function createMessagingAdapterRegistry(
  factories: Partial<Record<ProviderId, MessagingAdapterFactory>>,
): MessagingAdapterRegistry {
  return {
    get(provider, account, capabilities) {
      const factory = factories[provider];
      return factory?.(account, capabilities);
    },
  };
}

/** Transitional registry; replace these factories with first-party provider connectors. */
export function createLegacyMessagingAdapterRegistry(): MessagingAdapterRegistry {
  const legacyFactory: MessagingAdapterFactory = (account, capabilities) =>
    new UnipileMessagingAdapter(account.provider, account, capabilities);
  return createMessagingAdapterRegistry({
    whatsapp: legacyFactory,
    instagram: legacyFactory,
    linkedin: legacyFactory,
    telegram: legacyFactory,
  });
}
