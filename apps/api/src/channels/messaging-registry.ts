import { PrismaClient } from "@prisma/client";
import type { ConnectedAccount, ProviderAdapter } from "./adapter.js";
import type { Capability, ProviderId } from "./catalog.js";
import type { ProviderQuotaProvider } from "../security/provider-quota.js";
import { UnipileMessagingAdapter } from "./unipile-adapter.js";
import { WhatsAppCloudMessagingAdapter } from "./whatsapp-messaging-adapter.js";
import { TelegramBotMessagingAdapter } from "./telegram-messaging-adapter.js";
import { InstagramMessagingAdapter } from "./instagram-messaging-adapter.js";

export type MessagingQuotaGate = (
  provider: ProviderQuotaProvider,
  operation: string,
  account: ConnectedAccount,
  resource?: string,
) => Promise<void>;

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
  quotaGate?: MessagingQuotaGate,
): MessagingAdapterRegistry {
  return {
    get(provider, account, capabilities) {
      const factory = factories[provider];
      const adapter = factory?.(account, capabilities);
      if (!adapter || !quotaGate || typeof adapter.sendMessage !== "function") return adapter;
      const unipileAdapter = adapter instanceof UnipileMessagingAdapter;
      const nativeQuotaProvider = provider === "whatsapp" || provider === "instagram" || provider === "telegram" || provider === "linkedin"
        ? provider : undefined;
      if (!unipileAdapter && !nativeQuotaProvider) return adapter;
      const quotaProvider: ProviderQuotaProvider = unipileAdapter ? "unipile" : nativeQuotaProvider!;
      return new Proxy(adapter, {
        get(target, property) {
          if (unipileAdapter && property === "listConversations") {
            return async (input: Parameters<ProviderAdapter["listConversations"]>[0]) => {
              await quotaGate("unipile", "chats.list", input.account, input.account.externalAccountId);
              return target.listConversations(input);
            };
          }
          if (unipileAdapter && property === "listMessages") {
            return async (input: Parameters<ProviderAdapter["listMessages"]>[0]) => {
              await quotaGate("unipile", "messages.list", input.account, input.externalThreadId);
              return target.listMessages(input);
            };
          }
          if (property === "sendMessage") {
            return async (input: Parameters<ProviderAdapter["sendMessage"]>[0]) => {
              await quotaGate(
                quotaProvider,
                unipileAdapter ? "chats.send" : "messages.send",
                input.account,
                input.externalThreadId ?? input.recipient,
              );
              return target.sendMessage(input);
            };
          }
          const value = Reflect.get(target, property, target) as unknown;
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    },
  };
}

/** Transitional registry; replace these factories with first-party provider connectors. */
export function createLegacyMessagingAdapterRegistry(prisma: PrismaClient, quotaGate?: MessagingQuotaGate): MessagingAdapterRegistry {
  const legacyFactory: MessagingAdapterFactory = (account, capabilities) =>
    new UnipileMessagingAdapter(account.provider, account, capabilities);
  return createMessagingAdapterRegistry({
    whatsapp: (account, capabilities) => new WhatsAppCloudMessagingAdapter(prisma, account, capabilities),
    instagram: (account, capabilities) => account.metadata?.authType === "instagram_login"
      ? new InstagramMessagingAdapter(prisma, account, capabilities)
      : legacyFactory(account, capabilities),
    linkedin: (account, capabilities) => account.metadata?.authType === "linkedin_member_oauth" ? undefined : legacyFactory(account, capabilities),
    telegram: (account, capabilities) => new TelegramBotMessagingAdapter(prisma, account, capabilities),
  }, quotaGate);
}
