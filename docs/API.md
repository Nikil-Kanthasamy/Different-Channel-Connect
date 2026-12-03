# API surface

Base path: `/api/v1`. JSON requests and responses unless noted. The provider catalog and readiness endpoints are public; account, agent, OAuth-start, inbox, and send endpoints require `Authorization: Bearer <session-token>`.

## Authentication

- `POST /auth/register` — create tenant, user, default agent, and session. Body: `{ tenantName, email, password }`; password minimum 12 characters.
- `POST /auth/login` — create a persistent bearer session. Body: `{ email, password }`.
- `GET /auth/me` — current user and tenant.
- `POST /auth/logout` — revoke current session.

Passwords are scrypt-hashed. Only SHA-256 digests of random bearer tokens are stored in the session table. Sessions expire after 30 days.

## Agents and providers

- `GET /agents` — list agents in the authenticated tenant.
- `POST /agents` — create an agent. Body: `{ name }`.
- `GET /agents/:agentId/accounts` — list accounts belonging to that tenant and agent.
- `GET /providers` — provider catalog, auth method, family, and capabilities.
- `GET /providers/readiness` — configuration-presence check only; it does not test provider connectivity.
- `POST /providers/account-capacity/check` — authenticated database-backed capacity preflight. Body: `{ agentId, providerId, requestedCount? }`.

## Gmail and Outlook connection

- `POST /agents/:agentId/providers/gmail/connect`
- `POST /agents/:agentId/providers/outlook/connect`

These endpoints create a one-time persisted OAuth attempt and return `{ authorizationUrl, expiresInSeconds }`. Complete authorization at the provider. Callback URLs:

- `GET /oauth/google/callback`
- `GET /oauth/microsoft/callback`

The callback exchanges the code with PKCE, retrieves the mailbox identity, enforces one-agent ownership, encrypts access/refresh tokens with AES-256-GCM, and creates or reconnects the account. Requires valid provider app credentials, a public callback URL, `OAUTH_STATE_SECRET` (at least 32 characters), and a base64-encoded 32-byte `TOKEN_ENCRYPTION_KEY`.


## Social messaging through Unipile

- POST /agents/:agentId/providers/:providerId/connect — for whatsapp, instagram, linkedin, telegram, or imap_smtp, returns a short-lived Hosted Auth URL. The Unipile callback token is random and stored only as a hash.
- GET /agents/:agentId/channels/:accountId/conversations?cursor=&limit=
- GET /agents/:agentId/channels/:accountId/conversations/:conversationId/messages?cursor=&limit=
- POST /agents/:agentId/channels/:accountId/conversations/:conversationId/messages — body { text, idempotencyKey }.
- POST /channels/unipile/callback/:callbackToken — Unipile Hosted Auth notification callback; not a user-facing route.
- POST /channels/webhook/unipile — receives signed Unipile v2 events. Verify unipile-signature against the raw request body using UNIPILE_WEBHOOK_SECRET.

The messaging adapter uses Unipile v2 account-scoped chat/message endpoints. The IMAP email adapter uses folder-scoped Unipile v2 email endpoints. The webhook handler stores unique events and upserts conversation/message records. Provider webhook endpoints must be registered in the Unipile dashboard with message and account lifecycle event types.



## Sender security rules

- GET /agents/:agentId/accounts/:accountId/sender-rules — get the per-account rule mode and identifiers.
- PUT /agents/:agentId/accounts/:accountId/sender-rules — body { mode: OFF|BLACKLIST|WHITELIST, senderIdentifiers: [] }.
- POST /agents/:agentId/accounts/:accountId/sender-rules/import — body { csv, mode? }; imports the first CSV column, up to 100 rows.

Inbound Unipile message/email events are checked against the account's rule before conversation/message persistence. WhatsApp identifiers are normalized to digits; other sender identifiers are trimmed and case-folded.


## Email inbox and delivery

All paths below are scoped to an authenticated tenant and agent and require a connected Gmail or Outlook account.

- `GET /agents/:agentId/email/accounts/:accountId/folders`
- `GET /agents/:agentId/email/accounts/:accountId/threads?folderId=&query=&cursor=&limit=`
- `GET /agents/:agentId/email/accounts/:accountId/threads/:threadId/messages?cursor=&limit=`
- `POST /agents/:agentId/email/accounts/:accountId/send`
- `POST /agents/:agentId/email/accounts/:accountId/reply`
- `POST /agents/:agentId/email/accounts/:accountId/reply-all`
- `POST /agents/:agentId/email/accounts/:accountId/forward`
- `POST /agents/:agentId/email/accounts/:accountId/mark-read`
- `POST /agents/:agentId/email/accounts/:accountId/archive`

Send/reply/forward bodies include `to`, optional `cc`/`bcc`, `subject`, `textBody` or `htmlBody`, and a caller-generated `idempotencyKey`. Reply adds `inReplyTo`; forward adds `forwardedMessageId`. Delivery attempts are recorded to prevent duplicate API submissions. Provider-specific behavior and delivery status are not yet end-to-end validated against live mailboxes.

## Not yet implemented

Unipile webhook-to-agent automation workers, email background sync/initial IMAP sync, attachment download/storage, folder picker, production UI polish, and robust production rate limiting/monitoring remain outstanding. This API is still a development branch; review security controls and deploy migrations before public use.
