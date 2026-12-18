# Different Channel Connect

A multi-account communications workspace for agent-scoped messaging and email channels.

## Provider catalog
- WhatsApp, Instagram, and Telegram use native provider APIs; LinkedIn supports native member-profile OAuth, member text publishing, and optional organization text/image publishing when the LinkedIn app has the required approved scopes. Existing Unipile-linked LinkedIn accounts remain on the transitional adapter.
- Gmail — Google OAuth and Gmail API.
- Outlook / Microsoft 365 — Microsoft OAuth and Microsoft Graph.
- Other email providers — direct native IMAP/SMTP with encrypted credentials, or transitional Unipile Hosted Auth for legacy accounts.

The capacity policy supports a minimum baseline of four connected accounts per provider per agent. The configured maximum is adjustable.

## Implemented in this branch
- React workspace with registration/sign-in, agent selection, mailbox connection actions, connected-account list with tenant-scoped disconnect and credential cleanup, email inbox, message reading, send/reply UI, and WhatsApp file selection/upload/send from the conversation composer.
- PostgreSQL/Prisma schema for tenants, users, sessions, agents, channel accounts, encrypted credentials, OAuth attempts, conversations, messages, attachments, sender rules, provider events, sync cursors, outbound delivery and audit records.

- Account disconnect marks the tenant-owned channel disconnected, removes its local encrypted credentials transactionally, terminalizes pending webhook receipts, preserves conversation history, and records an audit event. Provider-side OAuth grants must still be revoked with the provider where applicable.
- Persistent tenant-scoped authentication: scrypt password hashes, random bearer sessions, SHA-256 session-token digests, logout/revocation, and tenant-scoped agent/account endpoints.
- Gmail and Outlook OAuth start/callback flow with authorization code + PKCE, signed expiring state, one-time persisted attempts, mailbox identity lookup, tenant/agent ownership checks, and AES-256-GCM credential encryption.
- Encrypted token refresh for Google, Microsoft, and LinkedIn (LinkedIn refresh depends on the app being eligible for refresh-token access).
- Gmail API and Microsoft Graph adapters for folders, conversation listing, message reading, sending, replying, reply-all, forwarding, mark-read and archive. Gmail, Outlook and Unipile-backed email now expose inbound attachment metadata and authenticated attachment downloads with a 10 MiB per-download cap.
- Legacy Unipile IMAP email adapter for folder-scoped inbox listing, reading threads, sending/replying, mark-read, archive and attachment download.
- Native IMAP/SMTP mailbox connection endpoint with public-DNS validation, IMAP/SMTP connection verification, AES-256-GCM encrypted credentials, direct folder/message reads, SMTP sends, read-state changes, archive moves and bounded attachment downloads. Legacy Unipile accounts remain on the Unipile adapter.
- Authenticated email and social conversation/message endpoints, outbound delivery idempotency records, and the first workspace UI for both provider families.
- Provider-neutral messaging adapter registry: API routes now depend on our own adapter contract, with the existing Unipile integration isolated as a replaceable legacy implementation.
- Native Instagram Login messaging: encrypted professional-account token connection, Graph API text replies, webhook signature and challenge verification, inbound DM normalization and persistence, and standard 24-hour reply-window enforcement. Requires Instagram Business/Creator accounts and Meta app permissions; configure the Instagram webhook fields in the Meta App Dashboard.
- Native LinkedIn OAuth and publishing: signed single-use state, server-side authorization-code exchange, OpenID Connect identity verification, encrypted credentials, tenant/agent ownership and account-capacity checks, serialized access-token refresh with refresh-token rotation when LinkedIn grants it, member text posts, and optional organization text/image posts when the app has the required approved scopes and the member has an eligible Page role. LinkedIn inbox messaging is not implemented.
- Instagram media and operational lifecycle: authenticated media download, tenant-scoped attachment retrieval, configurable retention cleanup, local filesystem storage by default, and optional S3-compatible object storage; Instagram reactions and long-lived token refresh are supported subject to Meta permissions.
- Telegram update handling includes edited messages/channel posts and callback-query interactions in addition to inbound message/media processing; supported media is stored and exposed through authenticated attachment routes.
- Native WhatsApp Cloud API integration: secure account registration with encrypted access-token storage, Meta Graph API text and media sending, authenticated workspace-file upload to Meta (20 MB cap, MIME allowlist, media-ID sends), webhook signature/challenge verification, inbound text/media normalization, and durable receipt recovery. Inbound images, videos, audio, documents and stickers are downloaded with authenticated requests, stored under opaque keys on the local filesystem, and exposed through tenant-authenticated attachment URLs. Configure a persistent private volume for WHATSAPP_MEDIA_DIR. Shared object storage for WhatsApp media is not implemented yet, so multi-instance production deployments must not rely on local media files being available across replicas.
- Per-account sender OFF/BLACKLIST/WHITELIST rules with API and UI controls; inbound Unipile webhook events are filtered before message persistence. Unsupported or missing Unipile provider names are rejected rather than misclassified. CSV first-column import is supported through the API.
- Account capacity is checked before linking and atomically rechecked in the database at callback time. Unipile hosted-auth callbacks also verify that the provider-returned account ID exactly matches the callback's requested account ID.
- Unipile webhook event receipts are persisted before business processing. Failed processing leaves an unprocessed receipt so a provider retry can resume it; completed events are acknowledged as duplicates. A scheduled API-side recovery worker polls older unprocessed receipts and replays them through the same signature-validated, idempotent handler; receipts for accounts not yet linked remain pending for subsequent polls.
- Background mailbox synchronization: Gmail History API checkpoints, Outlook Graph per-folder delta links with full-snapshot recovery after HTTP 410, native IMAP per-folder UIDVALIDITY/UID checkpoints with forward-only incremental fetches and mailbox rebuild on UIDVALIDITY change, idempotent message/attachment persistence, and per-account retry backoff. When Redis is configured, owner-checked renewable Redis leases coordinate mailbox sync and Unipile/WhatsApp/Telegram webhook-recovery pollers across API replicas; without Redis, run one API worker instance.
- Unit tests, CI, local PostgreSQL/Redis Compose setup, Redis-backed source-IP authentication/API limits and tenant-wide API request limits (tenant limits are process-local without Redis), with fail-closed behavior when Redis is configured but unavailable, and provider/API/architecture documentation.

## Not production-ready yet
This branch has substantial provider, synchronization, webhook-recovery, media-retention, and operational-health foundations, but it has not completed production acceptance. Remaining work includes live-provider verification with the user's own Google, Microsoft, Meta, LinkedIn, Telegram and IMAP/SMTP credentials and app approvals; end-to-end tests against real provider sandboxes; a restored-copy migration/baseline rehearsal for any existing database; security review and penetration testing; per-provider usage quotas and tier-aware billing limits (tenant-wide API request limits are already implemented); alert delivery and operational dashboards for webhook backlog, sync failures and worker health; backup/restore and disaster-recovery rehearsal; and deployment-specific hardening.

The initial Prisma migration is committed and CI verifies it against a clean PostgreSQL database. This does not establish that it can be applied to an existing populated database. Follow [the migration and baseline procedure](docs/DATABASE_MIGRATIONS.md), and do not run the initial create-schema migration against an existing database. Production migration rollout remains a separately controlled operation.

The Unipile adapter remains transitional for legacy linked accounts. Native Instagram, LinkedIn, Telegram, WhatsApp, Gmail, Microsoft Graph and IMAP/SMTP functionality is subject to each provider's permissions, approval, account eligibility and API limitations. The provider readiness endpoint checks configuration presence only; it does not verify provider connectivity.

Do not expose this development branch publicly or connect production mailboxes until the remaining security, provider, migration and operational controls are reviewed.

## Local development
1. Copy `.env.example` to `apps/api/.env` and set `DATABASE_URL`, `REDIS_URL`, `WEB_ORIGIN`, and `APP_BASE_URL`.
2. For Google/Outlook connections, configure the matching OAuth client ID, secret and exact redirect URI, plus `OAUTH_STATE_SECRET` (at least 32 random characters), `TOKEN_ENCRYPTION_KEY` (base64-encoded 32-byte key), and optionally `TOKEN_ENCRYPTION_KEY_ID`.
3. Only legacy Unipile-linked accounts require `UNIPILE_DSN`, `UNIPILE_ACCESS_TOKEN`, `UNIPILE_WEBHOOK_SECRET`, and a public HTTPS `UNIPILE_WEBHOOK_BASE_URL`; native LinkedIn OAuth and direct IMAP/SMTP do not use Unipile. For native Instagram, configure `INSTAGRAM_GRAPH_API_VERSION`, `INSTAGRAM_WEBHOOK_VERIFY_TOKEN`, `META_APP_SECRET`, `TOKEN_ENCRYPTION_KEY`, and a public HTTPS webhook endpoint `/api/v1/webhooks/instagram`; configure the Instagram `messages` webhook field in the Meta App Dashboard. For native WhatsApp, also configure `WHATSAPP_GRAPH_API_VERSION` and `WHATSAPP_WEBHOOK_VERIFY_TOKEN`; register the public HTTPS callback `/api/v1/webhooks/whatsapp` in the Meta App Dashboard using that verify token and the same `META_APP_SECRET` for signature validation. Unipile settings are only for existing legacy accounts and the transitional webhook integration.
4. Start dependencies from the repository root: `docker compose up -d`.
5. In `apps/api`, run `npm install`, `npm run db:push` against a local development database, then `npm run dev`. For production, use the reviewed and committed Prisma migration workflow described in [database migrations](docs/DATABASE_MIGRATIONS.md); never use `db push` against production.
6. In `apps/web`, run `npm install` and `npm run dev`.
7. Open `http://localhost:5173`. API health is at `http://localhost:4101/health`.

## Documentation
- [Product requirements](docs/PRODUCT_REQUIREMENTS.md)
- [Architecture](docs/ARCHITECTURE.md)
- [Provider setup](docs/PROVIDER_SETUP.md)
- [API reference](docs/API.md)
- [Prisma data model](prisma/schema.prisma)
- [Database migration and baseline procedure](docs/DATABASE_MIGRATIONS.md)
- [Operations and monitoring](docs/OPERATIONS.md)
- [Provider quota policy and configuration requirements](docs/PROVIDER_QUOTAS.md)
- [PostgreSQL backup and restore rehearsal](docs/BACKUP_RESTORE.md)

## Security baseline
Use HTTPS, least-privilege OAuth scopes, encrypted provider credentials, strict tenant/agent/account authorization enforced by composite tenant-agent foreign keys, webhook verification, idempotent sends, audit logging, shared Redis-backed API and authentication rate limits, key rotation, and retention/export/delete controls. Configure `REDIS_URL` for shared limits across API instances; without it, development falls back to a process-local limiter. When Redis is configured but unavailable, authentication requests fail closed with HTTP 503. Never commit real secrets.
