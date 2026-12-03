# Architecture

## Stack baseline
- API: Node.js, Express, TypeScript
- Database: PostgreSQL
- Queue/cache: Redis + BullMQ
- Web app: React + TypeScript
- Social messaging: platform-owned provider adapters (target); temporary Unipile compatibility adapter (current)
- Email: Gmail API, Microsoft Graph, native IMAP/SMTP adapter (planned); temporary Unipile IMAP compatibility adapter

## High-level flow
1. User selects an agent and starts a provider connection.
2. API creates short-lived OAuth/hosted-auth state bound to tenant, user, agent, and provider.
3. Callback validates state and exchanges authorization code.
4. Tokens are encrypted and account mapping is stored.
5. Webhook/sync worker validates, deduplicates, persists, and enqueues normalized events.
6. Worker checks account status and sender policy, then updates messages and sync cursors.
7. Configured inbound events can trigger an agent run.
8. Agent reply is sent through the same account/thread, subject to policy.
9. Outbound result and provider delivery state are recorded.

## Isolation model
Every communication record is scoped by tenant_id, agent_id, and channel_account_id. Every query must enforce ownership server-side. Never trust agent_id or account_id supplied by a client without resolving ownership.

A provider account is unique per provider and external account ID. Shared accounts require an explicit permission model.

## Account capacity
Use configurable max_accounts_per_provider_per_agent. Default minimum supported capacity is 4. Do not hard-code four as a database ceiling. Enforce plan limits transactionally.

## Core entities
tenants, users, agents, channel_accounts, encrypted_credentials, conversations, messages, message_attachments, provider_events, outbound_deliveries, sender_rules, audit_logs, sync_cursors.

## Provider adapter contract

Provider integrations must be implemented behind our own provider-neutral interfaces. Product routes, account lifecycle, persistence, webhook receipts, retries, and normalized message models must not depend on a third-party aggregator's account IDs, hosted-auth URLs, payload shapes, or SDK. Each provider adapter owns only provider-specific authentication, API calls, pagination, rate-limit handling, webhook verification, and event normalization. The current Unipile integration is a transitional adapter and must not become a required dependency of the core platform.
Each adapter exposes capabilities and operations:
- connect, refresh, revoke
- listAccounts, listConversations, listMessages, getMessage
- sendMessage, search, sync
- verifyWebhook, normalizeEvent, getCapabilities

Email adapters additionally expose listFolders, listThreads, sendEmail, reply, replyAll, forward, markRead, archive, and attachment metadata/download where supported.

## Reliability
- Inbound webhook processing is at-least-once; handlers must be idempotent.
- Persist event receipt before queue acknowledgement.
- Use provider event IDs or stable provider-scoped fingerprints for deduplication.
- Outbound sends use client idempotency keys and a send ledger.
- Retry transient failures with exponential backoff and jitter.
- Do not retry permanent auth/validation failures indefinitely.
- Apply provider-specific rate limits and concurrency controls.
- Use dead-letter queues and controlled replay tooling.

## Observability
Record structured logs with tenant/agent/account IDs, provider, event ID, correlation ID, and result. Never log tokens, message bodies by default, or attachment contents. Track webhook lag, sync lag, queue depth, send failures, OAuth refresh failures, and throttling.

## Configuration
DATABASE_URL, REDIS_URL, APP_BASE_URL, API_BASE_URL, TOKEN_ENCRYPTION_KEY or managed KMS, (legacy only) UNIPILE_DSN, UNIPILE_ACCESS_TOKEN, UNIPILE_WEBHOOK_BASE_URL, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REDIRECT_URI, MICROSOFT_CLIENT_ID, MICROSOFT_CLIENT_SECRET, MICROSOFT_REDIRECT_URI, WEBHOOK_SIGNING_SECRET.
