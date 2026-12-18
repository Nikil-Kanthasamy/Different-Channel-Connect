import type { ConnectedAccount } from "../channels/adapter.js";
import { GmailAdapter, type GmailQuotaGate } from "./google-adapter.js";
import { MicrosoftGraphAdapter, type MicrosoftGraphQuotaGate } from "./microsoft-adapter.js";
import { UnipileEmailAdapter, type UnipileEmailQuotaGate } from "./unipile-email-adapter.js";
import { NativeImapSmtpAdapter, type NativeEmailQuotaGate, type NativeImapSmtpCredentials } from "./native-imap-smtp-adapter.js";
import type { EmailProviderAdapter } from "./types.js";

export interface EmailAccessTokenResolver {
  (account: ConnectedAccount): Promise<string>;
}

export function createEmailAdapterRegistry(
  resolveAccessToken: EmailAccessTokenResolver,
  resolveNativeCredentials?: (account: ConnectedAccount) => Promise<NativeImapSmtpCredentials>,
  gmailQuotaGate?: GmailQuotaGate,
  microsoftGraphQuotaGate?: MicrosoftGraphQuotaGate,
  unipileEmailQuotaGate?: UnipileEmailQuotaGate,
  nativeEmailQuotaGate?: NativeEmailQuotaGate,
) {
  const unipile = new UnipileEmailAdapter(fetch, unipileEmailQuotaGate);
  const native = resolveNativeCredentials ? new NativeImapSmtpAdapter(resolveNativeCredentials, nativeEmailQuotaGate) : undefined;
  const adapters: Record<"gmail" | "outlook", EmailProviderAdapter> = {
    gmail: new GmailAdapter(resolveAccessToken, fetch, gmailQuotaGate),
    outlook: new MicrosoftGraphAdapter(resolveAccessToken, fetch, microsoftGraphQuotaGate),
  };
  return {
    get(provider: string, account?: ConnectedAccount): EmailProviderAdapter | undefined {
      if (provider === "gmail" || provider === "outlook") return adapters[provider];
      if (provider === "imap_smtp") {
        return account?.metadata?.transport === "native" ? native : unipile;
      }
      return undefined;
    },
  };
}
