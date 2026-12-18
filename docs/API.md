# API surface

Base path: `/api/v1`. JSON requests and responses unless noted. The provider catalog and readiness endpoints are public; account, agent, OAuth-start, inbox, and send endpoints require `Authorization: Bearer <session-token>`.

## Authentication

- `POST /auth/register` — create tenant, user, default agent, and session. Body: `{ tenantName, email, password }`; password minimum 12 characters.
- `POST /auth/login` — create a persistent bearer session. Body: `{ email, password }`.
- `GET /auth/me` — current user and tenant.
- `POST /auth/logout` — revoke current session. Authentication responses use `Cache-Control: no-store` because registration and login return bearer session tokens.

Passwords are scrypt-hashed. Only SHA-256 digests of random bearer tokens are stored in the session table. Sessions expire after 30 days. An hourly maintenance worker removes expired session rows and expired one-time OAuth/Hosted Auth connection attempts in bounded batches. The optional `/health/metrics` endpoint is disabled unless `METRICS_BEARER_TOKEN` contains at least 32 non-whitespace characters. The API applies Helmet security headers and restricts browser CORS to the comma-separated `WEB_ORIGIN` allowlist. Entries are normalized to HTTP(S) origins; paths, credentials, query strings, fragments, empty list entries, and non-web schemes are rejected at startup. An unset or blank `WEB_ORIGIN` disables cross-origin browser access. Authentication endpoints have a separate limit of 10 requests per 15 minutes per source IP. Other API routes are limited to 300 requests per minute per source IP; when `REDIS_URL` is configured, counters are shared across API instances and requests fail closed if Redis is unavailable. Without Redis, the API uses bounded per-process counters, so production multi-instance deployments should configure Redis.

## Agents and providers

- `GET /agents` — list agents in the authenticated tenant.
- `POST /agents` — create an agent. Body: `{ name }`.
- `GET /agents/:agentId/accounts` — list accounts belonging to that tenant and agent.
- `DELETE /agents/:agentId/accounts/:accountId` — tenant- and agent-scoped, idempotent disconnect. Marks the account disconnected, deletes locally stored encrypted credentials, marks pending webhook receipts as terminally skipped, and writes an audit record in the same transaction while retaining conversations and message history. Remote provider OAuth grants are not revoked by this endpoint; revoke app access separately in the provider account when required.
- `GET /providers` — provider catalog, auth method, family, and capabilities.
- `GET /providers/readiness` — configuration-presence check only; it does not test provider connectivity.
- `POST /providers/account-capacity/check` — authenticated database-backed capacity preflight. Body: `{ agentId, providerId, requestedCount? }`.

## Native IMAP/SMTP connection

- `POST /agents/:agentId/providers/imap_smtp/connect-native` — connect a mailbox directly without Unipile. Body: `{ emailAddress, displayName?, imap: { host, port, secure, username, password }, smtp: { host, port, secure, username, password } }`.
- IMAP supports TLS port 993 or STARTTLS port 143; SMTP supports implicit TLS port 465 or STARTTLS port 587. The API checks that both hosts resolve to public addresses, verifies IMAP login and SMTP transport, encrypts the complete credential set using AES-256-GCM, and stores `metadata.transport=native`.
- Native connections use the local IMAP/SMTP adapter. Existing Hosted Auth accounts continue to use the transitional Unipile adapter. Configure `TOKEN_ENCRYPTION_KEY` and optionally `TOKEN_ENCRYPTION_KEY_ID`. Native IMAP sync also performs a daily UID inventory reconciliation per folder to remove locally indexed messages that have been expunged from the mailbox; incremental UID checkpoints remain in place between audits.

## Gmail and Outlook connection

- `POST /agents/:agentId/providers/gmail/connect`
- `POST /agents/:agentId/providers/outlook/connect`

These endpoints create a one-time persisted OAuth attempt and return `{ authorizationUrl, expiresInSeconds }`. Complete authorization at the provider. Callback URLs:

- `GET /oauth/google/callback`
- `GET /oauth/microsoft/callback`

The callback exchanges the code with PKCE, retrieves the mailbox identity, enforces one-agent ownership, encrypts access/refresh tokens with AES-256-GCM, and creates or reconnects the account. Requires valid provider app credentials, a public callback URL, `OAUTH_STATE_SECRET` (at least 32 characters), and a base64-encoded 32-byte `TOKEN_ENCRYPTION_KEY`.

## LinkedIn member-profile connection and publishing

- `POST /agents/:agentId/providers/linkedin/connect` — begin native LinkedIn member OAuth and return the authorization URL.
- `GET /oauth/linkedin/callback` — validate one-time signed state, exchange the authorization code, verify the member through OpenID Connect, and store encrypted credentials.
- `POST /agents/:agentId/channels/:accountId/linkedin/posts` — publish a text-only post to the connected member profile. Expiring access tokens are refreshed under an account lock when LinkedIn has granted a refresh token; rotated refresh tokens are encrypted and persisted.
- `POST /agents/:agentId/channels/:accountId/linkedin/organizations/:organizationId/media` — upload a base64 JPEG, PNG, or GIF (maximum 8 MiB) as an organization-owned LinkedIn image. Body: `{ imageBase64, mimeType }`. Returns an `imageUrn`.
- `POST /agents/:agentId/channels/:accountId/linkedin/organizations/:organizationId/posts` — publish an organization-authored post. Body: `{ text, imageUrn? }`; use the image URN returned by the media endpoint for an image post. Account lookups are scoped to the authenticated tenant and agent. Organization ID is supplied explicitly and LinkedIn validates the member's organization role when uploading/publishing.

The native OAuth flow requests `openid profile email w_member_social` by default. Set `LINKEDIN_ORGANIZATION_PUBLISHING_ENABLED=true` only after LinkedIn approves the app for organization publishing, then reconnect to request `w_organization_social`. Organization routes require the stored `w_organization_social` scope and return a permission error if it is absent. LinkedIn restricts organization publishing and company-owned image uploads to members with eligible Page roles (such as administrator, content admin, or direct sponsored content poster); the LinkedIn app must also be approved for the relevant Marketing API access. An OAuth consent screen or a connected member account alone does not prove organization authorization. Expired tokens on the new organization routes currently require reconnect before upload/publishing. LinkedIn inbox messaging is not available through this public API integration.

Requires LinkedIn app credentials, the exact registered redirect URI, `OAUTH_STATE_SECRET`, `TOKEN_ENCRYPTION_KEY`, and `LINKEDIN_API_VERSION`.


## Messaging endpoints

- `POST /agents/:agentId/providers/whatsapp/connect` — connect a WhatsApp Cloud API phone number using `{ phoneNumberId, accessToken, businessAccountId?, displayName? }`; the access token is encrypted at rest.
- `POST /agents/:agentId/providers/instagram/connect` — connect an Instagram professional account with `{ accessToken }` from Instagram Login. Requires `instagram_business_basic` and `instagram_business_manage_messages`; token is encrypted at rest.
- `POST /agents/:agentId/providers/instagram/:accountId/conversations/:conversationId/messages/:messageId/reaction` — react to an inbound customer message with an emoji using `{ action: "react", emoji }`, change the reaction by sending another emoji, or remove it with `{ action: "unreact" }`. The route uses the provider conversation ID and message ID, verifies that the connected account, conversation, and inbound message belong together before calling Meta, and audits the action. Requires the Instagram Messaging permission and applicable Meta app review/advanced access.\n- `POST /agents/:agentId/providers/instagram/:accountId/refresh` — tenant- and agent-scoped manual refresh of an eligible Instagram Login long-lived token. The replacement token is encrypted, its expiry is persisted, and the action is audited. Meta requires a long-lived token to be at least 24 hours old before refresh. An API worker checks every six hours for connected accounts with a recorded expiry within 14 days and refreshes them automatically; it uses per-account Redis leases when REDIS_URL is configured. Accounts without a recorded expiry are skipped and can be refreshed manually.
- `POST /agents/:agentId/providers/:providerId/connect` — transitional Unipile Hosted Auth flow for linkedin, telegram, or imap_smtp. The callback token is random and stored only as a hash.
- GET /agents/:agentId/channels/:accountId/conversations?cursor=&limit=
- GET /agents/:agentId/channels/:accountId/conversations/:conversationId/messages?cursor=&limit=
- `POST /agents/:agentId/channels/:accountId/conversations/:conversationId/messages` — body `{ text?, media?, idempotencyKey }`. For WhatsApp media, provide either `{ type, url, fileName?, mimeType?, caption? }` with a public HTTPS URL, or `{ type, mediaId, fileName?, mimeType?, caption? }` using a Meta media ID returned by the upload endpoint.
- `POST /agents/:agentId/channels/:accountId/media` — authenticated WhatsApp-only binary upload. Send raw bytes with `Content-Type: application/octet-stream`, `X-Media-Type` (an allowed MIME type), and optional `X-File-Name`; response includes `{ mediaId, fileName, mimeType, byteSize }`. Maximum upload size is 20 MB. Use the returned `mediaId` in the message send request.
- `GET /attachments/instagram/:attachmentId` — authenticated, tenant-scoped retrieval for Instagram inbound media downloaded from allowlisted Meta CDN hosts. Downloads are limited to 20 MB and stored under opaque keys; view-once/ephemeral and Story-only payload URLs are not retained. A background worker purges expired Instagram media after 30 days by default (configurable with `INSTAGRAM_MEDIA_RETENTION_DAYS`, 1–3650 days) while retaining message/attachment metadata and clearing the expired storage key. `INSTAGRAM_MEDIA_STORAGE=local` uses a private local directory for development; `INSTAGRAM_MEDIA_STORAGE=s3` uses signed AWS Signature V4 requests to a private S3-compatible bucket configured with `INSTAGRAM_MEDIA_S3_ENDPOINT`, `INSTAGRAM_MEDIA_S3_BUCKET`, `INSTAGRAM_MEDIA_S3_REGION`, `INSTAGRAM_MEDIA_S3_ACCESS_KEY`, and `INSTAGRAM_MEDIA_S3_SECRET_KEY`. Configure the same object store and least-privilege credentials on every API instance before switching; existing local files are not migrated automatically. When Redis is configured, cleanup is protected by a distributed lease.
- POST /channels/unipile/callback/:callbackToken — Unipile Hosted Auth notification callback; not a user-facing route.
- POST /channels/webhook/unipile — receives signed Unipile v2 events. Verify unipile-signature against the raw request body using UNIPILE_WEBHOOK_SECRET.

WhatsApp and Instagram messaging use Meta APIs directly. Telegram uses its native Bot API. The `/webhooks/telegram/:botId` receiver validates the per-bot secret header and persists deduplicated update receipts; subscribed updates include messages, channel posts, edited messages/channel posts, and callback queries. Edits update stored messages, while callback queries are recorded as interaction events and acknowledged through `answerCallbackQuery`. LinkedIn member-profile OAuth and text publishing use the native LinkedIn API; previously connected Unipile LinkedIn accounts remain on the transitional adapter. Legacy IMAP accounts connected through Hosted Auth still use Unipile v2 email endpoints; accounts created with the native IMAP/SMTP endpoint connect directly to their configured mail servers. Instagram webhook verification and ingestion are available at `GET/POST /webhooks/instagram`; configure the `messages` and `message_reactions` fields and callback URL in the Meta App Dashboard. Customer reactions are normalized separately from messages and update the target outbound message metadata without incrementing conversation unread counts. Set `INSTAGRAM_WEBHOOK_VERIFY_TOKEN`, `META_APP_SECRET`, and `INSTAGRAM_GRAPH_API_VERSION`. Instagram replies are restricted to the standard 24-hour window after a customer message. Instagram webhook message metadata also preserves Meta Business Agent `admin_text` and optional `handoff_reason` values (such as `human_requested`) when supplied. If Meta returns error `100` / subcode `2534037`, the API reports that Meta Business Agent currently owns the thread and instructs operators to wait for the `messaging_handovers` `pass_thread_control` event; the send is not retried automatically. Unipile webhook endpoints must be registered in the Unipile dashboard for the providers that still use it.



## Sender security rules

- GET /agents/:agentId/accounts/:accountId/sender-rules — get the per-account rule mode and identifiers.
- PUT /agents/:agentId/accounts/:accountId/sender-rules — body { mode: OFF|BLACKLIST|WHITELIST, senderIdentifiers: [] }.
- POST /agents/:agentId/accounts/:accountId/sender-rules/import — body { csv, mode? }; imports the first CSV column, up to 100 rows.

Inbound Unipile message/email events are checked against the account's rule before conversation/message persistence. WhatsApp identifiers are normalized to digits; other sender identifiers are trimmed and case-folded.


## Email inbox and delivery

- `GET /agents/:agentId/inbox/threads?cursor=&limit=` — tenant- and agent-scoped cross-account email inbox over locally synchronized Gmail, Outlook, and IMAP/SMTP conversations. Each result includes its `accountId`, provider, and account address so the client can route subsequent read/send actions to the originating mailbox. The cursor is opaque and stable across equal timestamps; invalid cursors return HTTP 400. This endpoint reads the local sync snapshot and does not issue live provider requests.

All paths below are scoped to an authenticated tenant and agent and require a connected Gmail, Outlook, native IMAP/SMTP, or transitional Unipile-backed IMAP account.

- `GET /agents/:agentId/email/accounts/:accountId/folders`
- `GET /agents/:agentId/email/accounts/:accountId/threads?folderId=&query=&cursor=&limit=`
- `GET /agents/:agentId/email/accounts/:accountId/threads/:threadId/messages?cursor=&limit=`
- `GET /agents/:agentId/email/accounts/:accountId/messages/:messageId/attachments/:attachmentId` — tenant-scoped attachment content retrieval for Gmail, Outlook, native IMAP/SMTP, and Unipile; response contains base64 content and decoded byte size, limited to 10 MiB.
- `POST /agents/:agentId/email/accounts/:accountId/send`
- `GET /agents/:agentId/email/accounts/:accountId/deliveries?idempotencyKey=` — returns tenant-scoped delivery status, provider message ID when known, and safe error code for an idempotency key. This lookup remains available for disconnected accounts so uncertain sends can be reconciled.
- `POST /agents/:agentId/email/accounts/:accountId/reply`
- `POST /agents/:agentId/email/accounts/:accountId/reply-all`
- `POST /agents/:agentId/email/accounts/:accountId/forward`
- `POST /agents/:agentId/email/accounts/:accountId/mark-read`
- `POST /agents/:agentId/email/accounts/:accountId/archive`

Email thread and message list endpoints return `nextCursor` when another page is available. Gmail and Outlook pass through provider page tokens; native IMAP uses a validated positive UID boundary so older pages do not repeat newer messages. The inbox UI exposes **Load older conversations** and **Load older messages** actions where the provider supplies another page.\n\nSend/reply/forward bodies include `to`, optional `cc`/`bcc`, `subject`, `textBody` or `htmlBody`, and a caller-generated `idempotencyKey`. New-message sends may include up to 10 `{ fileName, mimeType, contentBase64 }` attachments, each limited to 3 MiB decoded, with a combined attachment limit of 9 MiB; the mailbox JSON body limit is 14 MiB. Filenames, MIME types and base64 data are validated. Reply adds `inReplyTo`; forward adds `forwardedMessageId`. Delivery attempts are recorded by mailbox and idempotency key. Explicit provider rejections are marked FAILED and may be retried with the same key. When a timeout, connection reset, or provider 5xx leaves acceptance uncertain, the API retains PROCESSING and returns deliveryStatus=UNKNOWN; do not retry with a new key because the provider may already have accepted the message. If the provider accepted a message but the local SENT-state write fails, the API returns 202 with trackingPending=true and also retains PROCESSING. Operators must reconcile these records against the provider mailbox before changing PROCESSING to SENT or FAILED. Provider-specific behavior and delivery status are not yet end-to-end validated against live mailboxes.

## Not yet implemented

Unipile webhook-to-agent automation workers, attachment previews for remaining channel UIs, production UI polish, live provider integration verification, and robust production rate limiting/monitoring remain outstanding. Instagram inbound media is downloaded from allowlisted Meta CDN hosts, stored server-side, and exposed to the authenticated message UI through tenant-scoped attachment URLs. This API is still a development branch; review security controls and deploy migrations before public use.


### Outlook folder delta synchronization

The background worker now calls the Outlook adapter's `syncFolderDelta` once per folder. During an incomplete round it persists and replays `nextCursor` exactly as returned; after the final page it stores `deltaCursor` for the next cycle. Changed/added messages and attachment metadata are upserted with per-folder membership metadata. A delta removal clears only that folder membership; the message is deleted locally only when no other known folder membership remains, avoiding loss when a message is moved between folders. The worker processes one delta page per folder per cycle and continues paging without waiting for the five-minute completed-round interval. The first delta call establishes the provider delta baseline; this path no longer performs a separate full folder scan for Outlook.


### Gmail incremental history synchronization

The background worker captures a Gmail history baseline before the initial folder index, then uses `syncHistory` for incremental changes so messages arriving during the full scan are replayed. It persists `startHistoryId` and any `nextPageToken`, hydrates added/changed message IDs through Gmail message lookup, and removes deleted IDs from the local account store. If Gmail returns HTTP 404 because the history checkpoint has expired, the worker discards that checkpoint and rebuilds the mailbox snapshot before establishing a new baseline.


### Background email synchronization

The API starts a background mailbox indexing worker for connected Gmail, Outlook, and IMAP/SMTP accounts. On SIGINT/SIGTERM, the server stops accepting new HTTP requests, drains in-flight mailbox and webhook-recovery workers, then closes the HTTP server and disconnects Prisma/Redis. Outlook uses per-folder Microsoft Graph delta synchronization, persisting continuation and delta links and applying additions, changes, and deletions. Gmail uses History API incremental synchronization after its initial index. Native IMAP/SMTP captures a per-folder UID checkpoint before the initial index, then fetches only messages with newer UIDs using forward pagination; the transitional Unipile email adapter continues periodic folder/thread scans. The worker idempotently upserts conversations, messages, and attachment metadata. Per-account folder continuation state is stored in the existing `SyncCursor.cursor` JSON string; `ChannelAccount.lastSyncAt` is updated after all folders finish. The worker polls every 60 seconds and starts a fresh folder scan after a five-minute account interval. Provider failures receive in-process exponential retry backoff up to 30 minutes; Graph/Gmail 401 responses mark the mailbox as requiring reconnection.

This remains a mixed synchronization implementation: Outlook uses provider-native delta sync, Gmail uses History API incremental sync after its initial index, native IMAP/SMTP uses per-folder UID checkpoints and forward pagination, and the transitional Unipile email adapter continues periodic folder scans. Message hydration follows provider message cursors for up to ten pages (1,000 messages) per thread per pass; providers without message cursors return their adapter-supported result set. Expired generic folder cursors restart that folder from its first page, relying on idempotent upserts. If Microsoft Graph returns 410 for an Outlook delta or continuation link, the worker clears that account's indexed mailbox snapshot and folder checkpoints, then rebuilds all folder delta snapshots to avoid retaining messages from an expired or legacy membership state. When REDIS_URL is configured, each account sync and each provider webhook-recovery poller (Unipile, WhatsApp, Telegram) is protected by a separate owner-checked Redis lease with automatic renewal and release, so multiple API replicas do not intentionally run the same recovery batch or mailbox sync concurrently. If Redis is not configured, only in-process guards are available; deploy one API worker instance for these background workers. Redis must be reachable for a replica to acquire a lease; lease acquisition failures fail closed and enter the worker retry path. Live webhook handlers still rely on persisted provider-event idempotency and database uniqueness constraints. Configure OAuth credentials and encryption keys before enabling mailbox accounts.


## Operational health and metrics

- `GET /health/live` reports process liveness without depending on the database.
- `GET /health` performs a database connectivity check and returns `503` when the database is unavailable.
- `GET /health/metrics` is disabled (`404`) unless `METRICS_BEARER_TOKEN` is configured. When enabled, call it with `Authorization: Bearer <token>`. It returns aggregate pending and older-than-five-minutes webhook receipt counts, pending receipts grouped by provider, pending receipts with recorded processing errors, the oldest pending receipt timestamp, channel account counts by status, outbound delivery counts by status, and process uptime. It does not expose raw webhook payloads, tenant identifiers, or credentials. Protect the token as an operational secret and do not expose this endpoint publicly without an authenticated monitoring gateway.
