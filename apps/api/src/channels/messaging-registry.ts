import { PrismaClient } from "@prisma/client";
import type { ConnectedAccount, ProviderAdapter } from "./adapter.js";
import type { Capability, ProviderId } from "./catalog.js";
import { UnipileMessagingAdapter } from "./unipile-adapter.js";
import { WhatsAppCloudMessagingAdapter } from "./whatsapp-messaging-adapter.js";
import { TelegramBotMessagingAdapter } from "./telegram-messaging-adapter.js";
import { InstagramMessagingAdapter } from "./instagram-messaging-adapter.js";

export type MessagingAdapterFactory = (
  account: ConnectedAccount,
  capabilities: readonly Capability[],
) => ProviderAdapter | undefined;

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
export function createLegacyMessagingAdapterRegistry(prisma: PrismaClient): MessagingAdapterRegistry {
  const legacyFactory: MessagingAdapterFactory = (account, capabilities) =>
    new UnipileMessagingAdapter(account.provider, account, capabilities);
  return createMessagingAdapterRegistry({
    whatsapp: (account, capabilities) => new WhatsAppCloudMessagingAdapter(prisma, account, capabilities),
    instagram: (account, capabilities) => account.metadata?.authType === "instagram_login"
      ? new InstagramMessagingAdapter(prisma, account, capabilities)
      : legacyFactory(account, capabilities),
    linkedin: (account, capabilities) => account.metadata?.authType === "linkedin_member_oauth" ? undefined : legacyFactory(account, capabilities),
    telegram: (account, capabilities) => new TelegramBotMessagingAdapter(prisma, account, capabilities),
  });
}
