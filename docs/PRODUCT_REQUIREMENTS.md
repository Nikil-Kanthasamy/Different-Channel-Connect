# Product requirements

## Goal
Provide a multi-account communications hub where an agent can receive, inspect, and send conversations across messaging channels and email providers.

## Supported providers
- WhatsApp, Instagram, LinkedIn, Telegram
- Gmail
- Microsoft Outlook / Microsoft 365
- Other email providers through supported IMAP/SMTP integrations

## Account capacity
- Minimum supported capacity: four connected accounts per provider, per agent.
- Four is a minimum target, not a fixed ceiling. Enforce configurable plan limits.
- Each account has independent credentials, health, sync cursor, webhook subscriptions, sender rules, and audit history.
- Prevent the same provider account from being linked to multiple agents unless explicit sharing is implemented.

## Core capabilities
1. Connect, reconnect, disconnect, and inspect account health.
2. Browse accounts, conversations, inboxes, folders, and threads with pagination.
3. Read full message and email-thread history.
4. Send messages and emails from a selected account.
5. Reply, reply-all, and forward email.
6. Search by supported provider fields.
7. Inspect delivery and synchronization state.
8. Configure per-account event triggers and sender allow/block rules.
9. View permitted attachments with file-size and malware controls.
10. Audit account changes and outbound sends.

## Provider capability matrix
| Provider | Read/list | Send | Search | Sync |
|---|---|---|---|---|
| WhatsApp | Chats/messages | Messages | Provider-dependent | Unipile webhooks |
| Instagram | Chats/messages | Messages | Provider-dependent | Unipile webhooks |
| LinkedIn | Chats/messages | Messages | Provider-dependent | Unipile webhooks |
| Telegram | Chats/messages | Messages | Provider-dependent | Unipile webhooks |
| Gmail | Mailboxes/threads | Send/reply/forward | Gmail query syntax | Gmail watch + Pub/Sub; polling fallback |
| Outlook | Folders/conversations | Send/reply/forward | Graph search/filter | Graph notifications; delta-query fallback |
| Generic email | IMAP folders/messages | SMTP send | IMAP SEARCH | IMAP IDLE or scheduled polling |

Provider capabilities vary. The API and UI must report unsupported actions honestly.

## Email requirements
- Prefer OAuth 2.0 for Gmail and Microsoft 365.
- Request least-privilege scopes and explain consent.
- Encrypt access and refresh tokens at rest; never expose tokens to browsers.
- Never store provider passwords in plaintext. Encrypt generic IMAP/SMTP credentials.
- Support inbox, sent, drafts where available, folders/labels, threads, attachments, unread state, archive, and search where supported.
- Support compose, reply, reply-all, and forward.
- Preserve native thread/reply semantics.
- Prevent duplicate sends using idempotency keys and an outbound-send ledger.
- Handle revocation, expired consent, throttling, quota errors, and provider outages.

## Security and privacy
- Enforce tenant, agent, and account ownership on every request.
- Verify webhook signatures/secrets and deduplicate provider events.
- Apply sender policies before invoking an agent.
- Require confirmation for destructive actions and optionally outbound sends.
- Maintain audit logs and retention/export/delete controls.
- Respect provider terms, rate limits, privacy rules, and applicable messaging/email laws.

## Initial non-goals
- Bulk unsolicited campaigns.
- Circumventing provider anti-abuse systems or account restrictions.
- Accessing private account data outside authorized provider APIs/sessions.
