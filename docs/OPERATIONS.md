# Operations and monitoring

## Credential encryption key handling

Provider credentials use AES-256-GCM. For routine deployments, configure `TOKEN_ENCRYPTION_KEYS` as a JSON object mapping key IDs to canonical padded Base64 32-byte keys, and set `TOKEN_ENCRYPTION_KEY_ID` to the active key ID. The active key encrypts new credentials; the key ID embedded in each encrypted payload selects the decryption key, allowing old credentials to remain readable during rotation. The same retained-key lookup is used by provider webhook handlers and webhook recovery workers, not only authenticated API operations. Keep at most 20 keys configured. The legacy single-key `TOKEN_ENCRYPTION_KEY` setting remains supported when `TOKEN_ENCRYPTION_KEYS` is absent.

**Rotation procedure:** generate a new independent 32-byte key and unique key ID. In phase one, add it to `TOKEN_ENCRYPTION_KEYS` on every API and worker instance while keeping the old `TOKEN_ENCRYPTION_KEY_ID` active; deploy and verify that all instances can decrypt with both old and new keys. In phase two, switch `TOKEN_ENCRYPTION_KEY_ID` to the new ID across the fleet. This two-phase rollout ensures instances still writing with the old key can decrypt credentials written by instances already using the new key. Verify reads and writes for every provider, then retain old keys until a separately verified inventory proves no stored credential payload references them. Do not remove an old key based only on age. Protect key material with a secret manager/KMS, never commit it to source control, and rehearse the full process on a restored database copy. Keep a verified database backup and a tested rollback configuration before changing the active key.

## Provider throttling and proactive quota policy

Provider-issued HTTP 429 responses are handled reactively: adapters preserve provider retry hints where available, and durable workers schedule retries without shortening a provider-specified `Retry-After`. This is not proactive quota enforcement and does not guarantee that requests stay below provider limits.

Provider quotas are not interchangeable. Gmail uses quota units and project/user scopes; Microsoft Graph evaluates overlapping service-specific scopes; Telegram distinguishes chat, group, and broadcast traffic; LinkedIn and Unipile have application/member or account/route-specific controls; native IMAP/SMTP depends on the mailbox host. WhatsApp and Instagram policies depend on the applicable Meta product, account, endpoint, and tier. Do not configure one generic requests-per-second value across these providers.

See [provider quota policy](PROVIDER_QUOTAS.md) for the verified dimensions, required configuration provenance, safe rollout sequence, and official references. Proactive provider budgets remain a production acceptance item until operator-specific values are collected, distributed enforcement is implemented, and shadow-mode behavior is validated. Paid or billable throughput modes must remain opt-in.

## Dependency security

The API pins Zod 4.6.7 or later to remain beyond the patched boundary for the high-severity array-validation resource-consumption advisory. Its npm overrides also force `deepmerge-ts` 8.0.2+ and `effect` 3.22.1+ beneath Prisma 6.19.3, whose published configuration package still pins vulnerable transitive releases. These overrides are compatibility workarounds: retain them until the Prisma 6 line publishes patched transitive dependencies, then remove them only after regenerating dependencies and rerunning the full API/migration suite. CI reports the API audit tree and fails on high or critical advisories in both API and web packages.

### Reproducible npm installs

The API and web workspaces each have a committed npm lockfile (lockfileVersion 3). CI runs `npm ci` directly in both workspaces and fails if either lockfile is missing or out of sync with its package manifest; it does not generate replacement lockfiles during validation. When changing dependencies, regenerate the affected workspace lockfile with `npm install` and commit the manifest and lockfile together. This keeps local, CI, and deployment dependency resolution reproducible.

## Media storage and API replica topology

WhatsApp inbound media is stored on the local filesystem under `WHATSAPP_MEDIA_DIR` (default `./var/whatsapp-media`). Mount a persistent, private volume for a single API instance and ensure the runtime user can read and write it. A persistent volume attached to one replica is not shared storage: this branch does not yet implement an S3-compatible or other shared object-storage adapter for WhatsApp media. Do not run multi-replica WhatsApp media ingestion in production unless every replica is guaranteed to read and write the same durable filesystem with consistent mount semantics, or shared object storage support is added and verified. Redis-backed worker leases do not make local media files shared.

Telegram inbound media is also stored on the local filesystem under `TELEGRAM_MEDIA_DIR` (default `./var/telegram-media`). Mount a persistent, private volume for a single API instance. A shared object-storage adapter is not implemented for Telegram, so a local volume attached to one replica does not make Telegram attachments available to another replica. WhatsApp uses its own `WHATSAPP_MEDIA_DIR` and has the same limitation. Instagram supports its separate S3-compatible media adapter; that capability must not be assumed to apply to WhatsApp or Telegram. Before changing replica count or media storage topology, rehearse attachment upload, webhook ingestion, retrieval through a different API instance, retention/deletion, backup, and restore using non-production data.

## API shutdown behavior

On `SIGINT` or `SIGTERM`, the API stops accepting new HTTP connections, asks each background worker to finish its current operation, waits for open HTTP connections to close, and then disconnects PostgreSQL and Redis. Graceful shutdown is bounded by a 20-second application deadline. If a provider operation, worker, or keep-alive connection prevents completion, the API closes remaining HTTP connections and exits with status 1 rather than hanging indefinitely. Configure the container or process supervisor termination grace period to at least 25 seconds so the application has time to complete its normal 20-second shutdown path. A forced exit can interrupt in-flight work; webhook receipts and outbound idempotency/recovery handling are intended to make interrupted work safe to retry or reconcile.

## Health endpoints

- `GET /health/live` is a liveness check and does not access PostgreSQL.
- `GET /health` checks PostgreSQL readiness and returns HTTP 503 when the database query fails.
- `GET /health/metrics` exposes aggregate operational counters and requires the `Authorization: Bearer` token configured in `METRICS_BEARER_TOKEN`. The token must contain at least 32 non-whitespace characters. When it is unset or invalid by configuration, the endpoint is hidden with HTTP 404.

The protected metrics response includes webhook receipt backlog and age, provider-level pending receipt counts, channel account status counts, outbound delivery status counts, and email sync worker counters. Email sync counters include cycle starts/completions, active cycles, account runs considered, account runs that returned without an error, account run failures, sustained lease-contention skips, cycle failures, and timestamps for the last cycle and account/cycle failures. A considered run may be skipped by cooldown or Redis lease contention; it is not a count of provider API calls or successfully synchronized accounts. The endpoint does not return tenant IDs, account IDs, webhook payloads, credentials, or provider error strings.

When Redis is configured, cumulative email-sync counters and last-event timestamps are atomically shared across API instances in the Redis hash `dcc:metrics:email-sync:v1`. The active-cycle gauge and telemetry write-failure count remain process-local. The metrics response reports `telemetryScope: "redis_shared"` when the shared snapshot is readable and `"process_local"` when Redis is not configured or its snapshot cannot be read. Redis counters have no application TTL; their survival across Redis restarts depends on the deployment's Redis persistence and backup configuration. They are shared operational counters, not a per-account ledger. Without Redis, all email-sync counters are process-local and reset when the API process restarts. Monitor `telemetryWriteFailures` and verify Redis persistence separately; centralized monitoring/alerting is still recommended.

Email account retry backoff is persisted on each `ChannelAccount` (`syncRetryAttempts` and `syncRetryAt`) so it survives API restarts and is shared by replicas through PostgreSQL. Failed runs use exponential delays from one minute up to thirty minutes; expired retry rows become eligible in the database query, so backed-off accounts do not consume the worker’s bounded account batch. Authentication failures transition the account to `RECONNECT_REQUIRED` and clear the retry schedule. The `0004_email_sync_retry_backoff` migration adds these fields and the scheduling index.

Email account sync uses an owner-checked Redis lease with periodic renewal. If renewal fails or the lease owner changes, the worker aborts its task signal and checks it after provider reads and before subsequent persistence. Provider SDK calls that do not accept an `AbortSignal` cannot be forcibly interrupted; their results are discarded when control returns and the worker observes lease loss. Gmail and Microsoft Graph adapter requests also have a 30-second abort timeout (combined with any caller-provided signal), bounding how long an unresponsive provider request can hold a worker. Database operations already in progress at the instant of lease loss may complete, so persistence remains idempotent and the next lease holder can safely replay the checkpointed page. IMAP UIDVALIDITY and expired Outlook delta-token snapshot resets replace the account's local snapshot, sync cursor, and last-sync marker in one PostgreSQL transaction so a database failure cannot leave a partially reset account.

## Alerting suggestions

- Alert when `/health` returns 503.
- Alert when pending webhook receipts older than five minutes increase or remain non-zero.
- Alert when webhook receipts with processing errors increase.

Webhook recovery workers share the `ProviderEvent` table but deliberately select only their own native event types. The Unipile worker excludes native WhatsApp, Instagram, and Telegram receipt types; the WhatsApp and Telegram workers select only their respective native receipt types. This prevents one provider's recovery batch from repeatedly consuming receipts that its handler cannot decode. Unipile receipts are replayed through the signed Unipile handler; native receipts use their provider-specific recovery path.
- Alert on sustained email sync account failures, lease-contention skips, cycle failures, or when the last account/cycle failure timestamp continues to advance.
- Alert when connected accounts require reconnection and investigate provider credential expiry or revoked permissions.

Do not expose `/health/metrics` publicly. Restrict access at the network layer in addition to its bearer token.

Authenticated API traffic is additionally rate-limited per tenant across API replicas when Redis is configured. The default is 600 requests per tenant per minute and can be changed with `TENANT_API_RATE_LIMIT_PER_MINUTE`. When `REDIS_URL` is set, startup waits for Redis readiness before opening the HTTP listener; an initial Redis connection failure aborts startup rather than exposing a partially protected API. The existing source-IP API limiter remains in force as a separate outer bound. Without Redis, tenant quotas fall back to process-local counters; run a single API instance or configure Redis when cross-replica enforcement is required. Public provider-readiness and authentication endpoints are outside the tenant quota and retain their own source-IP protections.

Public provider webhook routes are rate-limited by source IP to 300 requests per minute before request-body parsing and signature verification. When Redis is configured, the webhook counter is shared across API replicas; without Redis it is process-local. This is an outer abuse-control layer and does not replace provider signature/token verification.

Source-IP limiters use Express `request.ip`. By default, proxy trust is disabled, so this resolves to the TCP socket peer and client-supplied `X-Forwarded-For` values are ignored. When deploying behind a reverse proxy or load balancer, set `TRUSTED_PROXY_IPS` to a comma-separated allowlist of the proxy's exact IP addresses or CIDR ranges. The API trusts forwarded addresses only when the request chain passes through one of those configured peers; hostnames, malformed entries, and wildcard `/0` ranges are rejected at startup. Configure the proxy to sanitize or correctly append `X-Forwarded-For`, and prevent untrusted clients from reaching the API directly. Never use blanket proxy trust or trust a range containing untrusted clients. If this setting is omitted behind a shared proxy, all callers will share the proxy peer's IP quota.

Provider account connections are capped per tenant, agent, and provider by `MAX_ACCOUNTS_PER_PROVIDER_PER_AGENT` (default: 10 when unset). Set it to a positive safe integer at or above each provider's supported minimum. An explicitly malformed, zero, negative, fractional, or unsafe value fails closed and prevents new connections; it is not replaced with the default.

The authenticated per-tenant API quota is configured with `TENANT_API_RATE_LIMIT_PER_MINUTE` (default: 600 when unset). The value must be a positive decimal safe integer. An explicitly malformed, zero, negative, fractional, or unsafe value prevents API startup rather than silently restoring the default.

## WhatsApp delivery-status ordering

WhatsApp status webhooks are durably recorded as provider events before their status is applied. The event timestamp is persisted on both the matching message and outbound-delivery row. Updates use a database-side conditional write: older timestamps are rejected, and equal timestamps are accepted only for known forward transitions (`sent` to `delivered`/`read`/`failed`, `delivered` to `read`). Because provider timestamps have second-level precision, conflicting terminal outcomes at the same timestamp (`failed` versus `delivered`/`read`) retain whichever state commits first. This prevents equal-time stale callbacks from regressing a known status, including when callbacks race across API instances. If a status receipt arrives before the send handler has created its local message, the send handler reconciles the durable receipt and persists the same provider timestamp on both the message and delivery row; this prevents a later stale callback from treating the reconciled message as if it had no status timestamp. Migration `0006_message_status_ordering` adds the message timestamp and backfills valid ISO timestamps previously stored in message metadata. Keep provider-event receipts and the message/delivery timestamp columns when upgrading; do not manually clear these ordering fields while pending callbacks may still be replayed.


## Ambiguous email delivery reconciliation

Email delivery rows can remain in `PROCESSING` when the provider outcome is uncertain (for example, a connection reset after the provider accepted the request) or when the provider accepted the message but the API could not persist `SENT`. The API intentionally blocks another submission with the same idempotency key. Do not automatically mark old `PROCESSING` rows as `FAILED` based only on age.

Find candidates for operator review:

```sql
SELECT id, "tenantId", "agentId", "channelAccountId", "idempotencyKey",
       "externalMessageId", "createdAt", "updatedAt"
FROM "OutboundDelivery"
WHERE status = 'PROCESSING'
ORDER BY "updatedAt" ASC;
```

For each row, inspect the provider mailbox's Sent Items and provider activity around the attempt time, using the account, recipient, subject, and message details available to the authorized operator. Then reconcile only after the provider outcome is known. Use the row ID and current status as a compare-and-set guard:

```sql
-- Set these psql variables to the exact row and provider message ID being reconciled.
-- The provider message ID is used only in the acceptance case.
\\set delivery_id 'replace-with-delivery-id'
\\set provider_message_id 'replace-with-provider-message-id'

-- Provider confirms acceptance. Supply the provider message ID if available.
UPDATE "OutboundDelivery"
SET status = 'SENT',
    "externalMessageId" = :'provider_message_id',
    "errorCode" = NULL,
    "statusUpdatedAt" = NOW(),
    "updatedAt" = NOW()
WHERE id = :'delivery_id' AND status = 'PROCESSING';

-- Use only when the provider confirms the message was not accepted.
UPDATE "OutboundDelivery"
SET status = 'FAILED',
    "errorCode" = 'MANUAL_RECONCILIATION_NOT_ACCEPTED',
    "statusUpdatedAt" = NOW(),
    "updatedAt" = NOW()
WHERE id = :'delivery_id' AND status = 'PROCESSING';
```

Check that exactly one row was updated. If zero rows were updated, reload the row and resolve the new state instead of overwriting it. Never release an uncertain idempotency reservation until the provider outcome has been independently checked; a false `FAILED` transition can permit a duplicate email.

## Additional provider send-path review

The shared channel messaging routes and email send/reply routes reserve idempotency keys before provider calls and retain reservations when provider acceptance is uncertain. WhatsApp and Unipile adapters also forward the key to their provider request; Telegram does not expose a provider idempotency key in this adapter, so the application reservation is the duplicate-send guard. Gmail, Microsoft Graph, and SMTP sends are likewise guarded by the application reservation; SMTP uses a deterministic Message-ID derived from the account and key, but that header is not a guarantee that a remote mail server will deduplicate. Unipile email sends also pass the key to the provider. If Unipile returns success without a provider message ID, the adapter treats the outcome as unknown instead of substituting the client key as a fabricated provider ID; the reservation remains blocked for reconciliation.

Instagram reactions are direct state-changing operations rather than message publication. Once Instagram accepts a reaction, audit-log persistence is best-effort and cannot turn the accepted provider operation into a failed HTTP response. A reaction provider timeout remains ambiguous; because the API operation sets or removes a reaction on an existing message rather than creating a new message, repeating the same action does not create a second outbound message. The route-level regression test covers acceptance followed by audit-log failure.

WhatsApp media upload creates a provider media object but does not send a message. If an upload response is lost after Meta accepted the upload, an orphan media object may remain; do not treat the upload as proof that a message was sent. Message sending itself uses the normal outbound-delivery reservation.

## LinkedIn post idempotency and reconciliation

LinkedIn member and organization publishing requests require an `idempotencyKey` (8–128 characters). The API reserves the key in `OutboundDelivery` before calling LinkedIn. A completed key replays the stored LinkedIn post ID without publishing again; a key already in `PROCESSING` is blocked. A definitive LinkedIn 400/401/403 rejection may release the reservation as `FAILED`; transport errors, timeouts, server errors, malformed responses, and accepted responses without a usable post ID remain `PROCESSING` with `PROVIDER_OUTCOME_UNKNOWN` when the database is writable. Do not retry an unresolved key or mark it failed based on age.

After LinkedIn returns a post ID, the API marks the delivery `SENT` with that ID before writing the audit event. Audit-log failure does not turn a successful provider publication into an API send failure. If persisting the accepted post ID itself fails, the API cannot guarantee that the ID was saved; the reservation remains blocked when possible and must be reconciled against LinkedIn Page/member activity before any retry. For unresolved rows, inspect LinkedIn's activity using the account and attempt time. If the post exists, reconcile the row to `SENT` and populate `externalMessageId`; only mark `FAILED` with a compare-and-set update when LinkedIn confirms the post was not created. Never reuse a key while provider acceptance remains uncertain.

## Ambiguous social-message delivery reconciliation

A social-message delivery can remain in PROCESSING when the provider has confirmed acceptance but a later local database write fails, or when a timeout/connection reset/malformed response prevents the application from learning whether the provider accepted the request. The send route records the provider message ID before creating the local conversation/message; if persistence then fails, it keeps the reservation non-retryable and records LOCAL_PERSISTENCE_PENDING when the database remains writable. If the provider outcome is ambiguous before a message ID is received, it records PROVIDER_OUTCOME_UNKNOWN and keeps the reservation in PROCESSING. Reusing the same idempotency key is blocked to avoid sending a second copy. If the database is unavailable during error handling, the row may remain PROCESSING without an error code or provider ID.

Explicit HTTP 429 throttling responses are handled separately from ambiguous outcomes. Gmail/Microsoft email sync, the social messaging adapters, and LinkedIn member/organization publishing preserve provider `Retry-After` metadata; Telegram's `parameters.retry_after` body field is also supported. Gmail and Microsoft OAuth token-exchange/profile throttling returns HTTP 429 with `Retry-After`; once token exchange succeeds, access/refresh tokens are encrypted on the one-time OAuth attempt before profile lookup, allowing a retried callback to reuse tokens rather than replay a consumed authorization code. Those temporary token fields are cleared after the mailbox account and credential transaction succeeds. A token-exchange 429 has no saved tokens and requires starting a fresh OAuth connection attempt. A mailbox profile lookup that returns HTTP 401 or 403 is treated as a definitive authorization rejection: the temporary OAuth token checkpoint is cleared and the user must reconnect and grant the requested permissions. Other non-rate-limit profile lookup failures remain retryable with the encrypted checkpoint retained. Connection setup preserves provider throttling for Instagram verification, token refresh and reactions; WhatsApp phone-number verification; Telegram bot verification and webhook registration; and Unipile hosted authentication and callback account verification. These setup routes return HTTP 429 and forward `Retry-After` when supplied. A Telegram webhook-registration 429 leaves the account in `PENDING` and retains its encrypted credentials so a reconnect can retry registration; definitive non-rate-limit registration failures continue to disconnect the account and remove the credentials. For a social send that receives an explicit HTTP 429 before provider acceptance, the API marks the reservation `FAILED` with `PROVIDER_RATE_LIMITED`, persists the requested deadline in `OutboundDelivery.retryAfterAt`, and returns HTTP 429 with a `Retry-After` header when the provider supplied a delay. Reuse of that idempotency key is blocked until the stored deadline expires, after which the normal compare-and-set reservation path can retry it. If the provider supplies no delay, no deadline is invented. This handling applies only to explicit 429 responses; timeouts, connection resets, malformed responses, and other ambiguous outcomes remain blocked in `PROCESSING` for reconciliation. Migration `0007_outbound_retry_after` adds the durable retry deadline.

Find social-message candidates for operator review:

```sql
SELECT d.id, d."tenantId", d."agentId", d."channelAccountId",
       a.provider, d."idempotencyKey", d."externalMessageId",
       d.status, d."errorCode", d."createdAt", d."updatedAt"
FROM "OutboundDelivery" AS d
JOIN "ChannelAccount" AS a ON a.id = d."channelAccountId"
WHERE d.status = 'PROCESSING'
  AND a.provider IN ('WHATSAPP', 'INSTAGRAM', 'LINKEDIN', 'TELEGRAM')
ORDER BY d."updatedAt" ASC;
```

For each row, inspect the provider's message/activity history and the originating request context using the account, recipient, and attempt time. If the provider confirms acceptance, reconcile the local conversation/message from authoritative provider data and preserve any known delivery-status timestamps before resolving the reservation. If the provider confirms non-acceptance and no provider message ID was returned, an operator may mark the row FAILED with a compare-and-set update guarded by the row ID and status = PROCESSING. If an externalMessageId exists, treat the attempt as provider-accepted: do not release that idempotency key, even if a later delivery status is FAILED; use a new idempotency key for a deliberate new send attempt. If the provider outcome cannot be established, leave the reservation blocked and escalate; do not mark it FAILED merely because it is old. LOCAL_PERSISTENCE_PENDING is an accepted-send/local-write failure, not evidence that the provider rejected the message.