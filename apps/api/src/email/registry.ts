import type { ConnectedAccount } from "../channels/adapter.js";
import { GmailAdapter } from "./google-adapter.js";
import { MicrosoftGraphAdapter } from "./microsoft-adapter.js";
import { UnipileEmailAdapter } from "./unipile-email-adapter.js";
import type { EmailProviderAdapter } from "./types.js";

export interface EmailAccessTokenResolver {
  (account: ConnectedAccount): Promise<string>;
}

export function createEmailAdapterRegistry(resolveAccessToken: EmailAccessTokenResolver) {
  const adapters: Record<"gmail" | "outlook" | "imap_smtp", EmailProviderAdapter> = {
    gmail: new GmailAdapter(resolveAccessToken),
    outlook: new MicrosoftGraphAdapter(resolveAccessToken),
    imap_smtp: new UnipileEmailAdapter(),
  };
  return {
    get(provider: string): EmailProviderAdapter | undefined {
      if (provider === "gmail" || provider === "outlook" || provider === "imap_smtp") return adapters[provider];
      return undefined;
    },
  };
}
