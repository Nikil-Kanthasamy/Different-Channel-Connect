export type ProviderId =
  | "whatsapp" | "instagram" | "linkedin" | "telegram"
  | "gmail" | "outlook" | "imap_smtp";

export type Capability =
  | "list_accounts" | "list_conversations" | "read_messages"
  | "send_messages" | "search" | "list_folders" | "reply"
  | "reply_all" | "forward" | "attachments" | "mark_read"
  | "archive" | "webhooks" | "incremental_sync" | "publish_member_posts";

export interface ProviderDefinition {
  id: ProviderId;
  label: string;
  family: "messaging" | "email";
  auth: "unipile_hosted" | "meta_cloud_api" | "instagram_login" | "linkedin_member_oauth" | "telegram_bot_api" | "google_oauth" | "microsoft_oauth" | "imap_smtp";
  minimumAccountsPerAgent: number;
  capabilities: readonly Capability[];
}

const messagingCapabilities = [
  "list_accounts", "list_conversations", "read_messages",
  "send_messages", "search", "attachments", "webhooks",
] as const satisfies readonly Capability[];

const emailCapabilities = [
  "list_accounts", "list_conversations", "read_messages",
  "send_messages", "search", "list_folders", "reply", "reply_all",
  "forward", "attachments", "mark_read", "archive", "incremental_sync",
] as const satisfies readonly Capability[];

export const PROVIDERS: readonly ProviderDefinition[] = [
  { id: "whatsapp", label: "WhatsApp", family: "messaging", auth: "meta_cloud_api", minimumAccountsPerAgent: 4, capabilities: messagingCapabilities },
  { id: "instagram", label: "Instagram", family: "messaging", auth: "instagram_login", minimumAccountsPerAgent: 4, capabilities: ["list_accounts", "list_conversations", "read_messages", "send_messages", "webhooks"] },
  { id: "linkedin", label: "LinkedIn", family: "messaging", auth: "linkedin_member_oauth", minimumAccountsPerAgent: 4, capabilities: ["publish_member_posts"] },
  { id: "telegram", label: "Telegram", family: "messaging", auth: "telegram_bot_api", minimumAccountsPerAgent: 4, capabilities: ["list_accounts", "list_conversations", "read_messages", "send_messages"] },
  { id: "gmail", label: "Gmail", family: "email", auth: "google_oauth", minimumAccountsPerAgent: 4, capabilities: emailCapabilities },
  { id: "outlook", label: "Outlook / Microsoft 365", family: "email", auth: "microsoft_oauth", minimumAccountsPerAgent: 4, capabilities: emailCapabilities },
  { id: "imap_smtp", label: "Other email (IMAP/SMTP)", family: "email", auth: "unipile_hosted", minimumAccountsPerAgent: 4, capabilities: emailCapabilities },
] as const;

export const DEFAULT_MAX_ACCOUNTS_PER_PROVIDER_PER_AGENT = 10;

export function getProvider(providerId: string): ProviderDefinition | undefined {
  return PROVIDERS.find((provider) => provider.id === providerId);
}