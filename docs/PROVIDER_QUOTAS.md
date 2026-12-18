# Provider quota policy

## Status

This document defines the safe boundary for proactive provider throttling. The Redis quota primitive is now wired to every Gmail, Microsoft Graph, and Unipile email HTTP request made through the email adapters, including background sync, inbox reads, attachment retrieval, and outbound email actions. Enforcement remains opt-in: only explicitly enabled operation policies are consumed, and no provider limits or operation costs are guessed. WhatsApp, Instagram, Telegram, LinkedIn, and native IMAP/SMTP adapter call sites are not yet wired to this quota service.

Do not add guessed global limits or treat a published example limit as a universal allowance. Provider limits can depend on the application, connected account, tenant, resource, operation, account tier, permissions, usage history, and current provider policy.

## Verified provider models

| Provider | Documented quota dimensions | Implementation consequence |
| --- | --- | --- |
| Gmail API | Quota units per minute per Cloud project and per user per project; method costs vary, and some read formats consume different quota units. Current published defaults are 1,200,000 units/project/minute and 6,000 units/user/project/minute; Google notes quotas can be viewed/changed in the Cloud console. Quota exhaustion can return HTTP 403 `User rate limit exceeded`, not only 429. | Budget by Google project and mailbox identity, and charge operation-specific quota units. A plain request counter is not equivalent to Gmail quota accounting. Treat the Cloud console values as authoritative for the actual project and map Gmail 403 quota errors into retry handling. |
| Microsoft Graph | Global and service-specific limits; scopes can include app, app/tenant, tenant, resource, and delegated user. Request type and workload affect throttling. | Model independent overlapping buckets. Do not use one global per-tenant or per-user request rate as a substitute for Graph's service-specific limits. Use response `Retry-After` and current Microsoft guidance. |
| WhatsApp Cloud API | Throughput and messaging restrictions depend on the product and account/phone-number configuration; platform throughput is not a universal safe sending rate. | Resolve the connected business/phone-number tier and applicable endpoint policy before configuring a budget. Keep delivery pacing configurable per account and operation. |
| Instagram Graph API | Limits depend on the API product, app, account, endpoint, and permission context; platform responses and usage headers are authoritative for the integration in use. | Do not transfer WhatsApp limits to Instagram. Configure and observe limits independently by app/account/endpoint where documented. |
| Telegram Bot API | Distinct constraints exist for one chat, groups, and broadcasts; paid broadcasts are an explicit opt-in with billing implications. | Separate per-chat, per-group, and broadcast budgets. Paid broadcast must remain disabled unless the operator explicitly enables and funds it. |
| LinkedIn API | Application-level and member-level daily limits; the applicable values are associated with the application/product access and can vary. | Require current application and member allowances from the LinkedIn developer portal or partner documentation. Do not hard-code a generic daily number. |
| Unipile | Method-level limits are configurable in the Unipile dashboard and apply per connected account and route; upstream providers also retain their own restrictions. | Treat the Unipile dashboard as the configuration source for the deployed plan. Distinguish Unipile method throttling from upstream provider throttling. |
| Native IMAP/SMTP | Limits are determined by the mailbox host, server, account, connection policy, and operation. There is no cross-vendor quota. | Require operator-supplied host/vendor policy. Bound concurrent connections and operation rates per account/server; never infer a universal IMAP/SMTP quota. |

## Implemented quota primitive and Gmail adapter integration

The API now contains `apps/api/src/security/provider-quota.ts` and focused tests. This is an opt-in enforcement primitive integrated with Gmail, Microsoft Graph, and Unipile email operations, not a completed multi-provider rollout:

- Policies are parsed from explicit JSON supplied by a future configuration integration. Each provider/operation must explicitly set `enabled` and define one to four scope dimensions.
- Each dimension supplies a positive integer `limit`, `windowMs`, and optional `cost` (default 1). `cost` supports provider-defined units such as Gmail quota units; it is not automatically inferred from an HTTP path or method. A `bucket` name lets distinct operations share a project/account quota; shared buckets must agree on limit and window.
- Supported identity scopes are application, tenant, connected account, and resource. Every configured scope identity is mandatory at consumption time; a missing identity returns a configuration error instead of skipping that dimension.
- Redis uses one Lua script, Redis server time, and constant-memory weighted rolling-window counters to check all configured dimensions before incrementing any of them. The approximation blends the current and previous fixed windows, smoothing boundary bursts without retaining one Redis record per operation. A denial increments none of the configured dimensions. Shared bucket names allow method-specific costs to debit the same provider project or account budget across operations.
- Redis keys contain SHA-256 digests of identity values, not raw account or tenant identifiers. All keys in a provider's atomic script use the same Redis Cluster hash tag, avoiding cross-slot script errors; this intentionally concentrates that provider's quota keys in one cluster slot. Redis failures propagate so an integration can fail closed.
- Missing policies return `unconfigured`; explicitly disabled policies return `disabled`. Neither path consumes quota.
- Parser, scope validation, identity handling, multi-scope invocation, denial metadata, and Redis failure behavior have unit coverage. CI now provisions Redis 7 and runs an integration test against the actual Lua script, verifying shared-bucket accounting and that a denied multi-scope operation does not partially debit another scope.

**Email provider enforcement now wired:** the API parses `PROVIDER_QUOTA_POLICIES_JSON` during startup, rejects malformed policy JSON, and refuses startup when enabled policies are configured without `REDIS_URL`. Gmail and Microsoft Graph adapter requests call their shared quota gates before resolving access tokens or issuing network requests. The interactive inbox routes and background sync worker receive both gates. Trusted database `tenantId` supplies tenant identity; each provider's authenticated `externalAccountId` supplies account and mailbox-resource identity. Raw identities are hashed before being written to Redis. Gmail's application identity is read from `GOOGLE_CLOUD_PROJECT_ID`; Graph's application identity is read from `MICROSOFT_CLIENT_ID`; Unipile's application/workspace identity is read from `UNIPILE_DSN`. Startup fails if an enabled application-scope policy lacks its provider application identifier. Each adapter maps endpoint paths and HTTP methods to explicit operation names and passes policy-configured costs to Redis. Quota denials become retryable HTTP 429 responses with `Retry-After` where available, and background sync uses the existing retry scheduler. Adapter gates are optional in unit construction and disabled/unconfigured policies preserve existing behavior. `/api/v1/providers/readiness` reports only whether enabled quota policies are configured; it does not claim that every provider is covered. Example shape (values below are illustrative only and must not be deployed without verifying the applicable provider allowance):\n\n```json\n[{\n  "provider": "gmail",\n  "operation": "messages.get",\n  "enabled": false,\n  "dimensions": [\n    { "scope": "application", "limit": 1000, "windowMs": 60000, "cost": 5, "bucket": "gmail-project-minute" },\n    { "scope": "account", "limit": 100, "windowMs": 60000, "cost": 5, "bucket": "gmail-user-minute" }\n  ]\n}]\n```\n\n**Gmail operation mapping currently implemented:** `labels.list`, `history.list`, `profile.get`, `threads.list`, `threads.get`, `messages.get`, `attachments.get`, `messages.send`, `messages.modify`, and `threads.modify`. **Microsoft Graph operation mapping currently implemented:** `folders.list`, `messages.delta`, `messages.list`, `attachments.list`, `attachments.get`, `messages.send`, `messages.reply`, `messages.reply_all`, `messages.forward`, `messages.modify`, and `messages.move`. **Unipile email operation mapping currently implemented:** `folders.list`, `emails.list`, `emails.get`, `emails.send`, `emails.modify`, and `attachments.get`. These names are stable policy keys, not statements of provider quota costs or universally applicable limits. Operators must still supply verified operation costs and shared bucket limits from the actual provider application and account configuration. No costs are hard-coded. **Still not implemented:** operator dashboard or account-specific policy provisioning, verified Gmail method-cost catalog and project-specific limit provisioning, adaptive Microsoft Graph budget derivation, remaining providers' adapter call-site integration, shadow mode, metrics/alerts, and large-scale Redis throughput testing. CI's Redis integration test also launches 30 simultaneous consumes against a limit of 10 and asserts exactly 10 are allowed. Gmail's documented quota-exhaustion HTTP 403 response is now classified as a retryable provider throttle when the response body identifies a quota reason (including user, general, and daily quota exhaustion); ordinary permission-denied 403 responses trigger the existing reconnect-required path. No policies are enabled by default. Proactive quota protection is active only for explicitly configured, enabled operation policies and only on the Gmail, Microsoft Graph, and Unipile email adapter call sites listed above. The other provider adapters remain reactive-only. Do not claim full multi-provider quota protection until the remaining adapters are wired and all policies have been reviewed against the connected provider accounts.

## Required policy model before enforcement

A future proactive limiter should support all of the following without conflating them:

1. **Provider identity:** native provider versus Unipile route; never apply a native-provider policy to a legacy Unipile adapter call by assumption.
2. **Scope:** application/project, tenant, connected account/member, resource/chat/phone number, and endpoint/method as applicable.
3. **Operation cost:** request count or provider-defined quota units. Gmail in particular cannot be represented faithfully by a single request counter.
4. **Window semantics:** fixed, rolling, daily UTC reset, token bucket, or provider-defined burst plus sustained windows.
5. **Configuration provenance:** operator-entered values, provider dashboard values, or explicitly versioned provider documentation, with source URL, last-verified date, and account/tier applicability.
6. **Shared coordination:** Redis-backed atomic enforcement for multi-instance deployments. A process-local limiter is not sufficient for a distributed provider account.
7. **Fail-safe behavior:** if a required policy is missing or invalid, do not silently substitute a guessed provider quota. Keep proactive enforcement disabled for that scope, surface the missing configuration operationally, and retain reactive 429 handling. If an operator explicitly enables a strict policy, malformed configuration must fail closed for the affected operation.
8. **Retry behavior:** respect provider `Retry-After`; never shorten a provider-specified delay. Keep ambiguous outbound outcomes subject to existing idempotency/reconciliation rules.
9. **Observability:** record aggregate throttling decisions by provider, scope class, and operation. Do not emit access tokens, message content, email addresses, phone numbers, or raw account identifiers as metric labels.
10. **Cost and consent:** paid or billable higher-throughput modes (for example Telegram paid broadcasts) require explicit operator opt-in and must not be enabled automatically.

## Rollout sequence

1. Inventory every remaining native and social-channel adapter operation and its actual provider endpoint.
2. Collect the applicable limits from each provider application/dashboard and the connected-account tier; store their provenance and expiry/review date.
3. Implement a pure policy parser/validator and unit tests before connecting it to provider calls.
4. Add Redis atomic multi-dimensional budget consumption and deterministic tests for concurrency, window boundaries, reset behavior, missing policies, and Redis unavailability.
5. Extend adapter-boundary enforcement to the remaining providers only after endpoint and operation identity are verified; ensure retries and idempotency reservations are not consumed twice.
6. Run shadow mode and compare predicted throttles with provider response headers and actual 429s.
7. Enable enforcement per provider and operation only after the operator reviews the measured impact and configured values.

## Official references

- Gmail API quotas (including May 2026 quota update): https://developers.google.com/workspace/gmail/api/guides/quotas
- Microsoft Graph throttling guidance: https://learn.microsoft.com/graph/throttling
- Microsoft Graph service-specific limits: https://learn.microsoft.com/graph/throttling-limits
- WhatsApp Cloud API overview and throughput context: https://developers.facebook.com/docs/whatsapp/cloud-api/overview
- Telegram Bot FAQ: https://core.telegram.org/bots/faq
- Telegram Bot API: https://core.telegram.org/bots/api
- LinkedIn API rate limits: https://learn.microsoft.com/en-us/linkedin/shared/api-guide/concepts/rate-limits
- Unipile rate limits: https://developer.unipile.com/docs/rate-limits
- Unipile provider limits and restrictions: https://developer.unipile.com/docs/provider-limits-and-restrictions

Provider documentation and dashboards change. Verify the current source and account-specific allowance before configuring or changing a production policy. This document is an architecture and operations guide, not a guarantee that any particular quota is available to this application.
