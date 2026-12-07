# Operations and monitoring

## Health endpoints

- `GET /health/live` is a liveness check and does not access PostgreSQL.
- `GET /health` checks PostgreSQL readiness and returns HTTP 503 when the database query fails.
- `GET /health/metrics` exposes aggregate operational counters and requires the `Authorization: Bearer` token configured in `METRICS_BEARER_TOKEN`. The token must contain at least 32 non-whitespace characters. When it is unset or invalid by configuration, the endpoint is hidden with HTTP 404.

The protected metrics response includes webhook receipt backlog and age, provider-level pending receipt counts, channel account status counts, outbound delivery status counts, and email sync worker counters. Email sync counters include cycle starts/completions, active cycles, account runs considered, account runs that returned without an error, account run failures, sustained lease-contention skips, cycle failures, and timestamps for the last cycle and account/cycle failures. A considered run may be skipped by cooldown or Redis lease contention; it is not a count of provider API calls or successfully synchronized accounts. The endpoint does not return tenant IDs, account IDs, webhook payloads, credentials, or provider error strings.

**Email sync worker counters are process-local and reset when the API process restarts.** In a multi-instance deployment they describe only the instance serving the metrics request; they are not a durable or cluster-wide ledger. Use centralized logs/metrics aggregation for fleet-wide alerting until durable worker telemetry is introduced.

## Alerting suggestions

- Alert when `/health` returns 503.
- Alert when pending webhook receipts older than five minutes increase or remain non-zero.
- Alert when webhook receipts with processing errors increase.
- Alert on sustained email sync account failures, lease-contention skips, cycle failures, or when the last account/cycle failure timestamp continues to advance.
- Alert when connected accounts require reconnection and investigate provider credential expiry or revoked permissions.

Do not expose `/health/metrics` publicly. Restrict access at the network layer in addition to its bearer token.
