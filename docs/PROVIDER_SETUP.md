# Different Channel Connect

A multi-account communications workspace for agent-scoped messaging and email channels.


Subscribe the Instagram webhook object to both `messages` and `message_reactions`. Incoming customer reactions are stored on the corresponding outbound message metadata; they do not create new chat messages or increase unread counts.\n\n## Instagram message reactions

The native Instagram Login messaging integration can react to an inbound customer message, change that reaction by sending another emoji, or remove the reaction. Use the tenant-scoped endpoint documented in `docs/API.md`; it accepts an inbound message ID from the same connected Instagram conversation. This uses the Instagram Messaging Send API's `sender_action=react` / `sender_action=unreact` actions and does not create a new chat message. Meta app review/advanced access and the `instagram_business_manage_messages` permission may be required for accounts outside the app's roles. A successful API response means Meta accepted the action; it is not a guarantee that the customer saw it. Instagram long-lived access tokens with a known expiry are automatically refreshed when they enter the 14-day refresh window. The worker uses a per-account Redis lease when Redis is configured, aborts an in-flight refresh if lease ownership is lost, and commits the encrypted replacement token together with its audit record in one database transaction. It processes at most 100 due accounts per poll, prioritizing the earliest expirations, and rechecks expiry immediately before requesting a replacement. Tokens without a recorded expiry are not automatically refreshed; reconnect or refresh those accounts manually.


Instagram inbound media is currently stored as private local files under `INSTAGRAM_MEDIA_DIR` (default `./var/instagram-media`). The API limits downloads to 20 MiB and exposes tenant-scoped attachment retrieval. A scheduled worker deletes local blobs after 30 days by default; set `INSTAGRAM_MEDIA_RETENTION_DAYS` to a value from 1 to 3650 to change the retention window. Invalid explicit values are rejected and the purge batch is skipped rather than silently substituting a different retention period. Attachment/message metadata remains after the blob is purged. For multi-instance production deployments, configure shared durable object storage and Redis-backed worker leases; the local filesystem is not a shared storage solution.

## Provider catalog
- WhatsApp and Instagram use native Meta APIs; Telegram uses the native Telegram Bot API connector. WhatsApp, Telegram, Instagram, and LinkedIn profile/publishing API requests are bounded by abort timeouts (30 seconds for normal calls, 60 seconds for LinkedIn image byte uploads). Instagram, WhatsApp, and Telegram media downloads use the same 30-second bound and reject redirects. WhatsApp and Telegram clients also reject redirects to prevent credentials or bot tokens being forwarded to another endpoint. LinkedIn authorization-code and refresh-token exchanges are bounded to 15 seconds; upload URLs must use HTTPS on an approved LinkedIn host without URL credentials or a custom port. LinkedIn supports native member-profile and organization text/image publishing through the Posts and Images APIs, member posts request `w_member_social` by default; organization publishing is opt-in via `LINKEDIN_ORGANIZATION_PUBLISHING_ENABLED=true` after LinkedIn grants the app `w_organization_social` Marketing API access and the member has an eligible organization Page role. Organization image publishing waits for the Images API asset status to become `AVAILABLE` before creating the post; failed or still-processing uploads are not posted. LinkedIn inbox messaging is not available through the public API and existing Unipile-linked LinkedIn accounts remain on the transitional adapter.
- Gmail — Google OAuth and Gmail API.
- Outlook / Microsoft 365 — Microsoft OAuth and Microsoft Graph.
- Other email providers — direct native IMAP/SMTP using encrypted mailbox credentials, or transitional Unipile Hosted Auth for legacy accounts.

The capacity policy supports a minimum baseline of four connected accounts per provider per agent. The configured maximum is adjustable.

## Implemented in this branch
- React workspace with registration/sign-in, agent selection, mailbox connection actions, connected-account list, email inbox, message reading, and send/reply UI.
- PostgreSQL/Prisma schema for tenants, users, sessions, agents, channel accounts, encrypted credentials, OAuth attempts, conversations, messages, attachments, sender rules, provider events, sync cursors, outbound delivery and audit records.
- Persistent tenant-scoped authentication: scrypt password hashes, random bearer sessions, SHA-256 session-token digests, logout/revocation, and tenant-scoped agent/account endpoints.
- Gmail and Outlook OAuth start/callback flow with authorization code + PKCE, signed expiring state, one-time persisted attempts, mailbox identity lookup, tenant/agent ownership checks, and AES-256-GCM credential encryption.
- Encrypted token refresh resolver for Google and Microsoft OAuth.
- Gmail API and Microsoft Graph adapters for folders, conversation listing, message reading, sending, replying, reply-all, forwarding, mark-read and archive. Both native adapters support file attachments on new messages; Gmail and Outlook message reads expose inbound attachment metadata and authenticated attachment-download endpoints. Gmail and Graph API requests and attachment downloads have 30-second timeouts and reject redirects so bearer credentials are not forwarded to redirected hosts. Google and Microsoft OAuth refresh requests are also bounded to 15 seconds and reject redirects. The transitional Unipile email adapter applies the same timeout and redirect protections to API and attachment requests. Gmail, Outlook and the transitional Unipile email adapter support attachment downloads with a 10 MiB per-download cap enforced before/while reading provider content. The inbox API validates filenames, MIME types and base64 payloads, with a 3 MiB per-file send limit, a 9 MiB aggregate attachment limit and a 14 MiB JSON request-body ceiling. Unipile sends attachments as multipart file parts; Gmail and Microsoft Graph use their native JSON APIs. Larger-file upload sessions are not implemented.
- Legacy Unipile IMAP email adapter for folder-scoped inbox listing, reading threads, sending/replying, mark-read and archive.
- Authenticated email and social conversation/message endpoints, outbound delivery idempotency records, and the first workspace UI for both provider families.
- Provider-neutral messaging adapter registry: API routes now depend on our own adapter contract, with the existing Unipile integration isolated as a replaceable legacy implementation.
- Native LinkedIn member-profile OAuth with signed, expiring, single-use state, server-side authorization-code exchange, OpenID Connect member verification, encrypted access/refresh-token storage, tenant/agent ownership checks, capacity enforcement, refresh-token rotation when LinkedIn grants refresh-token access, text-only member-profile publishing, organization-authored text/image posts, and organization-owned image upload. Organization publishing requires `w_organization_social`, app approval for the relevant LinkedIn API product, and an eligible Page role; these requirements cannot be satisfied by code alone. Inbox messaging is not included.
- Per-account sender OFF/BLACKLIST/WHITELIST rules with API and UI controls; inbound Unipile webhook events are filtered before message persistence. Unsupported or missing Unipile provider names are rejected rather than misclassified. CSV first-column import is supported through the API.
- Account capacity is checked before linking and atomically rechecked in the database at callback time. Unipile hosted-auth callbacks also verify that the provider-returned account ID exactly matches the callback's requested account ID.
- Unipile webhook event receipts are persisted before business processing. Failed processing leaves an unprocessed receipt so a provider retry can resume it; completed events are acknowledged as duplicates. A scheduled API-side recovery worker polls older unprocessed receipts and replays them through the same signature-validated, idempotent handler; receipts for accounts not yet linked remain pending for subsequent polls.
- Unit tests, CI, local PostgreSQL/Redis Compose setup, Redis-backed shared authentication rate limiting (with fail-closed behavior when Redis is configured but unavailable), and provider/API/architecture documentation.

## Not production-ready yet
Live provider account tests require the user's own Google and Microsoft OAuth app credentials. Instagram reactions, LinkedIn inbox messaging (not publicly available), live provider verification with real customer credentials, richer Telegram update support, existing-database migration baseline/upgrade rehearsal, production deployment automation and hardening, persistent-media lifecycle/retention controls, operational metrics and alerting, and end-to-end tests remain outstanding. CI verifies clean-database migration installation; it does not prove that the initial migration can safely be applied to an existing populated database. The current Unipile adapter is transitional and is not the target architecture. The current inbox UI can select and view one connected email account at a time. The provider readiness endpoint checks configuration presence only; it does not verify provider connectivity.

Do not expose this development branch publicly or connect production mailboxes until the remaining security and operational controls are reviewed.

## Local development
1. Copy `.env.example` to `apps/api/.env` and set `DATABASE_URL`, `REDIS_URL`, `WEB_ORIGIN`, and `APP_BASE_URL`.
2. For Google/Outlook connections, configure the matching OAuth client ID, secret and exact redirect URI, plus `OAUTH_STATE_SECRET` (at least 32 random characters), `TOKEN_ENCRYPTION_KEY` (base64-encoded 32-byte key), and optionally `TOKEN_ENCRYPTION_KEY_ID`. For key rotation, configure `TOKEN_ENCRYPTION_KEYS` as a JSON object of key IDs to base64-encoded 32-byte keys, and set `TOKEN_ENCRYPTION_KEY_ID` to the active entry; retain old entries until no stored credential payload references them.
3. For native LinkedIn member posting, configure `LINKEDIN_CLIENT_ID`, `LINKEDIN_CLIENT_SECRET`, `LINKEDIN_REDIRECT_URI` (register the exact callback URL in the LinkedIn Developer Portal), `OAUTH_STATE_SECRET` (at least 32 characters), `TOKEN_ENCRYPTION_KEY`, and `LINKEDIN_API_VERSION` (YYYYMM). The workspace starts LinkedIn's standard three-legged OAuth consent flow; the callback validates signed, expiring, single-use state, exchanges the authorization code server-side, verifies the member via OpenID Connect, and stores tokens encrypted. Request `openid profile email w_member_social w_organization_social`. Member-profile text posts use `w_member_social`. Organization publishing accepts an explicit organization ID and supports text plus one JPEG/PNG/GIF image (8 MiB max) uploaded via the native Images API; the token must include `w_organization_social` and the member must hold an eligible Page role. LinkedIn must approve the app for the required Marketing API access. This path does not connect LinkedIn inbox messaging. Expired tokens on organization media/post routes currently require reconnect; member-profile publishing retains its refresh-token flow. LinkedIn's standard confidential web-app flow uses the client secret; PKCE documentation applies to its native loopback app flow and is not enabled here. Existing Unipile LinkedIn and IMAP accounts still require `UNIPILE_DSN`, `UNIPILE_ACCESS_TOKEN`, `UNIPILE_WEBHOOK_SECRET`, and a public HTTPS `UNIPILE_WEBHOOK_BASE_URL`. For native Instagram, configure `INSTAGRAM_GRAPH_API_VERSION`, `INSTAGRAM_WEBHOOK_VERIFY_TOKEN`, `META_APP_SECRET`, `TOKEN_ENCRYPTION_KEY`, and a public HTTPS `API_BASE_URL` for `/api/v1/webhooks/instagram`. Add the Instagram `messages` webhook field in the Meta App Dashboard.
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

## Security baseline
Use HTTPS, least-privilege OAuth scopes, encrypted provider credentials, strict tenant/agent/account authorization enforced by composite tenant-agent foreign keys, webhook verification, idempotent sends, audit logging, shared Redis-backed authentication rate limits, key rotation, and retention/export/delete controls. Configure `REDIS_URL` for shared limits across API instances; without it, development falls back to a process-local limiter. When Redis is configured but unavailable, authentication requests fail closed with HTTP 503. Never commit real secrets.

## Native WhatsApp Cloud API (first-party connector foundation)

The API includes a first-party account registration endpoint:

- `POST /api/v1/agents/:agentId/providers/whatsapp/connect`
- Body: `phoneNumberId`, `accessToken`, and optional `businessAccountId` / `displayName`
- The server verifies the phone-number ID against Meta Graph API before saving it.
- The access token is encrypted with the existing AES-256-GCM credential storage; it is never returned in the response.
- Configure `WHATSAPP_GRAPH_API_VERSION` to a currently supported Meta Graph API version and configure `TOKEN_ENCRYPTION_KEY` / `TOKEN_ENCRYPTION_KEY_ID`.

The connector primitives in `apps/api/src/channels/whatsapp-cloud.ts` send text messages directly through Meta's official Cloud API, verify Meta webhook signatures using the exact raw request body, validate webhook subscription challenges, and normalize inbound text events.

This is an initial connector, not a production-complete WhatsApp inbox: text sending is wired into the messaging adapter, inbound text webhook events are persisted with deduplication, and the API reads conversations from its own database. Supported inbound media downloads use Meta's media metadata endpoint, accept only HTTPS download URLs on `fbcdn.net` / `fbsbx.com` domains, reject redirects, enforce a 20 MB streaming limit, and store files under opaque keys with tenant-scoped authenticated retrieval. Outbound media upload and send primitives are also available. Durable webhook receipts are committed before processing, and an API recovery worker retries older unprocessed WhatsApp events. Delivery-status callbacks (sent, delivered, read, failed) are stored against matching outbound messages and delivery records. Production credentials, live account testing, and Meta app review remain outstanding. WhatsApp message charges and Meta business eligibility may still apply; this implementation does not guarantee free messaging.


## Native Telegram Bot API (initial connector)

Connect a Telegram bot using the token issued by BotFather:

- `POST /api/v1/agents/:agentId/providers/telegram/connect`
- Body: `{ "botToken": "<bot-token>" }`
- The API calls Telegram `getMe` to verify the token and bot identity before saving.
- The bot token is encrypted using the existing AES-256-GCM credential storage and is never returned.
- Telegram text sends use the official `sendMessage` Bot API through the native messaging adapter.
- Configure `TOKEN_ENCRYPTION_KEY` and optionally `TOKEN_ENCRYPTION_KEY_ID`.

The API registers a per-bot HTTPS webhook at `/api/v1/webhooks/telegram/:botId`, validates Telegram’s `X-Telegram-Bot-Api-Secret-Token` header, persists durable update receipts, and recovers failed processing. Inbound text messages and supported channel posts are stored as conversations and messages. Edited messages and edited channel posts update the matching stored message instead of creating duplicates; callback queries with a chat message are recorded as distinct inbound interaction events with their callback data. The webhook subscribes to `message`, `channel_post`, `edited_message`, `edited_channel_post`, and `callback_query` updates. Supported media types (photos, documents, videos, audio, voice notes, video notes, animations and stickers) are downloaded to local storage with a 20 MB maximum per file. Authenticated attachment URLs are returned with message data; unsafe stored MIME metadata is served as `application/octet-stream` to prevent response-header injection. Configure `TELEGRAM_MEDIA_DIR` to a persistent volume; the default `./var/telegram-media` directory is suitable only for local development. A bot cannot initiate a private conversation with a user; the user must first start the bot. Group/channel permissions and Telegram bot platform limits also apply.


## Native Instagram Login messaging (first-party connector)

The Instagram connector uses Meta's Instagram API with Instagram Login, so a Facebook Page is not required. It supports Instagram Professional accounts (Business and Creator), not personal accounts.

1. Create/configure a Meta app and add the Instagram product using Instagram Login.
2. Request the `instagram_business_basic` and `instagram_business_manage_messages` permissions. Public multi-customer use requires the appropriate Meta app review/advanced access; development-mode access is limited to app roles and test accounts.
3. Obtain an Instagram Login access token with those permissions. The workspace's **Connect Instagram professional account** form accepts the token and verifies the account profile before encrypting and storing it.
4. Configure `INSTAGRAM_GRAPH_API_VERSION` (the example uses `v26.0`), `INSTAGRAM_WEBHOOK_VERIFY_TOKEN`, `META_APP_SECRET`, `TOKEN_ENCRYPTION_KEY`, and a public HTTPS `API_BASE_URL`.
5. In the Meta App Dashboard, configure the Instagram webhook callback as `https://YOUR_API_HOST/api/v1/webhooks/instagram`, use the same verify token, and subscribe to the `messages` field. The endpoint verifies `hub.challenge` and `X-Hub-Signature-256`, then persists inbound DMs and supported media attachments. Media downloads enforce a 20 MB streaming limit, and attachment responses fall back to `application/octet-stream` if stored MIME metadata is malformed. Media is stored locally under `INSTAGRAM_MEDIA_DIR` (default `./var/instagram-media`), so production must mount a durable private volume. The API enforces the standard 24-hour reply window (with Meta-defined ad-entry exceptions not yet modeled). Media is stored through a configurable storage adapter: local filesystem for development, or private S3-compatible object storage for shared multi-instance deployments. Set `INSTAGRAM_MEDIA_STORAGE=s3`, `INSTAGRAM_MEDIA_S3_ENDPOINT` (HTTPS), `INSTAGRAM_MEDIA_S3_BUCKET`, `INSTAGRAM_MEDIA_S3_REGION`, `INSTAGRAM_MEDIA_S3_ACCESS_KEY`, and `INSTAGRAM_MEDIA_S3_SECRET_KEY`; use a least-privilege bucket credential and private bucket policy. S3-compatible PUT/GET/DELETE requests reject redirects and use a 30-second timeout. Upload content types are restricted to a strict MIME type/subtype token; malformed values and parameters are rejected before the request is signed. `INSTAGRAM_MEDIA_RETENTION_DAYS` defaults to 30 days. The object store must be configured consistently for every API instance before switching existing data; existing local files are not migrated automatically. A tenant-scoped manual refresh endpoint is available at `POST /api/v1/agents/:agentId/providers/instagram/:accountId/refresh`; it uses Meta's long-lived-token refresh endpoint and records the resulting expiry. Refresh requires a valid token eligible for refresh (Meta requires it to be at least 24 hours old). An API-side worker checks every six hours for connected Instagram accounts whose recorded token expiry is within 14 days, refreshes eligible tokens, encrypts the replacement, and records an audit event. The worker uses per-account Redis leases when REDIS_URL is configured; without Redis, run only one API instance. Credentials without a recorded expiry are skipped and can be refreshed manually through the endpoint.
6. A customer must initiate the conversation before the app can reply. The current adapter enforces the standard 24-hour reply window. Reactions (including inbound reaction webhooks), manual and scheduled token refresh, and organization publishing controls are implemented, but still require Meta app review and live-account validation. OAuth redirect onboarding for Instagram is not implemented.

The Instagram Login API uses `graph.instagram.com` and the `instagram_business_*` permission family. Meta documents this as a separate Instagram API path from the older Facebook Login / Messenger Platform integration. Existing legacy Unipile-connected Instagram accounts continue to use the legacy adapter until reconnected through the native token form.

## Native IMAP/SMTP mailboxes

The API can connect directly to an IMAP mailbox and SMTP submission server without Unipile:

- `POST /api/v1/agents/:agentId/providers/imap_smtp/connect-native`
- Body includes `emailAddress`, optional `displayName`, and `imap` / `smtp` objects with `host`, `port`, `secure`, `username`, and `password`.
- Supported secure configurations are IMAP TLS on port 993 or IMAP STARTTLS on port 143, and SMTP TLS on port 465 or SMTP STARTTLS on port 587.
- The API resolves both hostnames, rejects private/reserved IPv4 ranges and all non-global or special-purpose IPv6 ranges, pins each connection to the validated public IP while preserving the DNS hostname for TLS certificate verification, verifies both connections, and encrypts credentials in the existing AES-256-GCM `secretCipher` field. The API never returns the password.
- Set `TOKEN_ENCRYPTION_KEY` to the canonical padded Base64 encoding of exactly 32 random bytes (44 characters, ending in `=`), and optionally set `TOKEN_ENCRYPTION_KEY_ID` to a non-empty identifier of at most 128 characters. Encrypted credential records are rejected if their IV, authentication tag, ciphertext, or key identifier is malformed. Native mail connections require no Unipile account or API token.
- Native accounts use the direct IMAP/SMTP adapter; legacy IMAP accounts created through Unipile Hosted Auth remain on the Unipile adapter.

The native adapter supports folder listing, recent message/thread reads, SMTP sending, IMAP read-state updates, archive moves, and attachment downloads. It caps parsed raw messages at 5 MiB each and 20 MiB combined per inbox read, caps attachment retrieval at 10 MiB, and supports basic reply-all recipient merging plus forwarded attachment transfer. It does not yet provide durable background mailbox synchronization, provider push notifications, complete original-header/HTML fidelity, or guaranteed SMTP Sent-folder copies. Use a mail provider with TLS/STARTTLS enabled; do not disable certificate verification.

## Native LinkedIn member publishing (OAuth)

The native LinkedIn connection uses the standard confidential web-app 3-legged OAuth authorization-code flow. Configure these server-side environment variables:

- `LINKEDIN_CLIENT_ID` and `LINKEDIN_CLIENT_SECRET` from the LinkedIn Developer Portal.
- `LINKEDIN_REDIRECT_URI` as the exact HTTPS callback URL registered for the app (the local example is for development only): `https://YOUR_API_HOST/api/v1/oauth/linkedin/callback`.
- `OAUTH_STATE_SECRET` with at least 32 characters, plus the existing `TOKEN_ENCRYPTION_KEY` and optional `TOKEN_ENCRYPTION_KEY_ID`.
- `LINKEDIN_API_VERSION` in `YYYYMM` format.

The workspace Connect action redirects the member to LinkedIn consent, exchanges the returned authorization code on the server, verifies the member through OpenID Connect, and encrypts access and any refresh token returned by LinkedIn. Before publishing, the API refreshes expiring access tokens under an account lock and persists rotated refresh tokens when the app is eligible for LinkedIn's refresh-token program. If LinkedIn does not grant a refresh token or refresh is rejected, the account is marked reconnect-required. The native connector currently publishes text posts to the authenticated member's personal feed with `w_member_social`. It does not provide LinkedIn inbox/DM access, organization-page publishing, or media posts. Those capabilities require separate API permissions/product access and are not advertised by the native provider capability catalog. LinkedIn app approval, member consent, token lifetime, and platform limits apply; successful OAuth configuration does not guarantee access to every LinkedIn API product.
