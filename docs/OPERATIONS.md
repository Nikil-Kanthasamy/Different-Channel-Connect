# Operations and monitoring

## Credential encryption key handling

Provider credentials use AES-256-GCM. For routine deployments, configure `TOKEN_ENCRYPTION_KEYS` as a JSON object mapping key IDs to canonical padded Base64 32-byte keys, and set `TOKEN_ENCRYPTION_KEY_ID` to the active key ID. The active key encrypts new credentials; the key ID embedded in each encrypted payload selects the decryption key, allowing old credentials to remain readable during rotation. The same retained-key lookup is used by provider webhook handlers and webhook recovery workers, not only authenticated API operations. Keep at most 20 keys configured. The legacy single-key `TOKEN_ENCRYPTION_KEY` setting remains supported when `TOKEN_ENCRYPTION_KEYS` is absent.

**Rotation procedure:** generate a new independent 32-byte key and unique key ID. In phase one, add it to `TOKEN_ENCRYPTION_KEYS` on every API and worker instance while keeping the old `TOKEN_ENCRYPTION_KEY_ID` active; deploy and verify that all instances can decrypt with both old and new keys. In phase two, switch `TOKEN_ENCRYPTION_KEY_ID` to the new ID across the fleet. This two-phase rollout ensures instances still writing with the old key can decrypt credentials written by instances already using the new key. Verify reads and writes for every provider, then retain old keys until a separately verified inventory proves no stored credential payload references them. Do not remove an old key based only on age. Protect key material with a secret manager/KMS, never commit it to source control, and rehearse the full process on a restored database copy. Keep a verified database backup and a tested rollback configuration before changing the active key.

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

Authenticated API traffic is additionally rate-limited per tenant across API replicas when Redis is configured. The default is 600 requests per tenant per minute and can be changed with `TENANT_API_RATE_LIMIT_PER_MINUTE`. The existing source-IP API limiter remains in force as a separate outer bound. Without Redis, tenant quotas fall back to process-local counters; run a single API instance or configure Redis when cross-replica enforcement is required. Public provider-readiness and authentication endpoints are outside the tenant quota and retain their own source-IP protections.

Public provider webhook routes are rate-limited by source IP to 300 requests per minute before request-body parsing and signature verification. When Redis is configured, the webhook counter is shared across API replicas; without Redis it is process-local. This is an outer abuse-control layer and does not replace provider signature/token verification.

Provider account connections are capped per tenant, agent, and provider by `MAX_ACCOUNTS_PER_PROVIDER_PER_AGENT` (default: 10 when unset). Set it to a positive safe integer at or above each provider's supported minimum. An explicitly malformed, zero, negative, fractional, or unsafe value fails closed and prevents new connections; it is not replaced with the default.

The authenticated per-tenant API quota is configured with `TENANT_API_RATE_LIMIT_PER_MINUTE` (default: 600 when unset). The value must be a positive decimal safe integer. An explicitly malformed, zero, negative, fractional, or unsafe value prevents API startup rather than silently restoring the default.
