# WhatsApp WABA unique-recipient ledger: implementation contract

## Status

**Not implemented. Do not claim the Meta WABA unique-recipient tier is enforced.** The current Redis provider quota engine protects configured request/operation budgets, but it is not a unique-recipient ledger. The current WhatsApp send contract supports free-form text and media; it does not expose approved template-message metadata. The adapter now derives the customer-service-window state from the latest persisted inbound webhook timestamp and fails closed for free-form sends when no valid inbound timestamp exists or the 24-hour window has expired. Approved template sends are still not implemented. The connection flow accepts an optional client-supplied `businessAccountId`, but only stores it as `verifiedBusinessAccountId` after Meta confirms that the connected phone-number ID is listed under that WABA. The phone-number membership check follows Meta cursor pagination (bounded to 20 pages of 100 IDs), charges the WABA lookup quota gate per page, and rebuilds each request against the fixed Graph API host rather than following arbitrary `paging.next` URLs. A missing WABA ID remains unverified and cannot be used for ledger enforcement. The verified WABA ID is still not the quota partition: the current Meta tier field is shared across phone numbers owned by the Business Manager.

This document records the implementation contract so a future change does not accidentally substitute request counts for recipient-tier enforcement.

## Controls that must remain separate

1. **Graph API request throttling** — request/operation budgets scoped to the applicable Meta app and resource.
2. **Phone-number throughput** — messages per second / throughput restrictions for a sender phone number.
3. **Business-Manager unique-recipient tier** — the distinct-recipient allowance over Meta's applicable rolling 24-hour period, shared across all phone numbers and WABAs owned by the same Business Manager.
4. **Customer-service-window eligibility** — whether a free-form message is permitted or an approved template is required.

The first three are different limits. Passing the Redis request quota gate does not prove that a WABA has remaining unique-recipient capacity.

## Required send contract

Before implementing the ledger, extend the WhatsApp send contract to represent message intent explicitly:

- Free-form text and media messages.
- Approved template messages, including template name, language, and validated components/parameters.
- The recipient identity.
- The idempotency key.
- A server-derived service-window classification based on the latest persisted inbound customer message timestamp for that conversation.

Never accept a client-supplied boolean such as `isWithinServiceWindow` or `countsTowardWabaTier`. Determine this on the server from persisted inbound webhook messages. If there is no trustworthy inbound timestamp, treat the window as closed. Validate the exact eligibility rules against the currently deployed WhatsApp product and Meta documentation before enabling sends.

## Proposed persistence model

Use a dedicated business-owner-scoped ledger, not Redis request counters and not a per-phone-number counter. Meta's current WABA object reference describes `whatsapp_business_manager_messaging_limit` as a Business Manager allowance shared across all phone numbers owned by the business. A WABA-only partition can therefore undercount usage if one Business Manager owns multiple WABAs. Before implementing the ledger, establish and persist the provider-verified owning Business Manager identity for each WABA; partition the recipient ledger by that owning business identity. Meta's documented `/{BUSINESS_ID}/owned_whatsapp_business_accounts` edge lists WABAs owned by a Business Manager and requires `business_management` plus an admin system-user access token. The connection flow currently has neither a Business Manager ID input nor a separately provisioned admin system-user credential, so this verification is not implemented. A future onboarding step must obtain the Business Manager ID and authorized admin credential through a secure operator/embedded-signup flow, call that edge, and verify the WABA is in the returned list. Do not treat a client-supplied Business Manager ID as trusted. Retain the verified WABA ID and channel-account ID for traceability, but do not assume WABA ID is the quota boundary.

A minimal relational design should support:

- `businessManagerId`: required provider-verified owning Business Manager identity; this is the quota partition for the unique-recipient limit.
- `wabaId`: required provider-verified WhatsApp Business Account ID for traceability and account relationship checks, not the sole quota partition.
- `recipientHash`: keyed HMAC of the normalized recipient phone number; do not store raw phone numbers in quota/ledger indexes.
- `lastAcceptedAt`: timestamp of the most recent qualifying accepted business-initiated conversation.
- `reservationOwner`: unique owner derived from channel-account ID plus idempotency key.
- `reservationState`: `RESERVED`, `ACCEPTED`, or `AMBIGUOUS`.
- `reservedAt` and `reservationExpiresAt` for pending sends.
- `channelAccountId` for traceability; it must not partition the Business-Manager-wide unique-recipient count.
- Unique constraint on `(businessManagerId, recipientHash)`, plus indexes supporting recent accepted recipients and pending reservations.

Use a secret HMAC key with key-versioning/rotation support. A plain SHA-256 hash of a phone number is susceptible to enumeration because phone-number space is small.

The exact Prisma model and migration should be chosen only after confirming the existing database migration baseline and the repository's credential/key-rotation conventions. Retain enough audit history to investigate provider reconciliation; do not delete a recipient immediately when its 24-hour counting window expires.

## Atomic reservation and send lifecycle

All reservation decisions for one owning Business Manager must serialize across API instances, including sends from different WABAs and phone numbers under that business. Use a database transaction and a Business-Manager-scoped PostgreSQL advisory lock (or an equivalently strong database primitive).

1. Validate tenant ownership of the connected channel account and require its trusted WABA ID. At connection time, resolve/verify the WABA-to-phone-number relationship through Meta's authenticated API and persist the provider-verified WABA ID; never trust the optional client-supplied `businessAccountId` as proof. Existing connections without a verified WABA mapping must be migrated/reverified before enforce mode.
2. Derive the service-window state from the latest inbound customer message in the target conversation. The current adapter enforces this for free-form text/media and rejects out-of-window sends before credential lookup/provider I/O; preserve this fail-closed behavior while adding approved template support.
3. If the message is customer-service-window traffic, do not debit the WABA unique-recipient ledger. Enforce the provider's free-form-message eligibility separately.
4. If the send starts a qualifying business-initiated conversation, require a validated approved template.
5. Under the owning-Business-Manager lock, expire only reservations that are proven abandoned and count both accepted qualifying recipients in the current rolling window and live reservations for new recipients.
6. If this recipient already has an accepted qualifying send in the window, do not consume a second unique-recipient slot. Otherwise reserve one slot before calling Meta.
7. Persist the reservation owner against the existing outbound idempotency record, then perform provider I/O outside the database transaction.
8. On provider acceptance, atomically mark the reservation accepted and set `lastAcceptedAt` using the provider acceptance timestamp (or a clearly documented local acceptance timestamp when Meta does not return one).
9. On a definite pre-acceptance rejection, release only the reservation owned by that idempotency key. Preserve any prior accepted-recipient timestamp.
10. On an ambiguous timeout/connection failure after request transmission, retain the reservation as `AMBIGUOUS`; do not free capacity until status-webhook or provider reconciliation proves the send was not accepted.
11. A retry with the same idempotency key must reuse/reconcile the same reservation. A retry from a second phone number under any WABA owned by the same Business Manager must see the same recipient ledger row.
12. A send accepted after a prior row has aged out of the rolling 24-hour window must count as a new unique recipient.

Do not hold a database transaction open across the external Meta request. Do not update `lastAcceptedAt` before provider acceptance. Pending reservations must count toward capacity to prevent concurrent sends from oversubscribing the Business Manager's shared unique-recipient allowance.

## Tier configuration and fail-safe behavior

- Read the current `whatsapp_business_manager_messaging_limit` field from the verified WABA object using Meta Graph API (`GET /{WABA_ID}?fields=whatsapp_business_manager_messaging_limit`) and persist the exact provider enum, source URL, retrieval time, and verified Business Manager identity. Meta's current Graph API reference lists `TIER_50`, `TIER_250`, `TIER_2K`, `TIER_10K`, `TIER_100K`, `TIER_UNLIMITED`, and `UNTIERED`. Do not silently translate an unknown/new enum into a numeric allowance. Where the API field is unavailable, stale, or cannot be verified, require an explicitly approved operator override with provenance, effective date, last-verified date, and source URL.
- Do not infer a messaging tier from a phone-number throughput setting, app request quota, or example documentation.
- Do not hardcode a universal tier.
- Do not enable enforcement until the connected WABA identity, owning Business Manager identity, and current provider tier are verified.
- In enforce mode, missing/expired tier configuration must fail closed for qualifying business-initiated sends, with a clear operational error; it must not silently skip the ledger.
- Shadow mode may record would-limit decisions but must not block sends. Shadow metrics must not contain raw phone numbers or recipient hashes.
- A provider tier upgrade/downgrade must be an explicit configuration change with audit history.

## Required tests before enforcement

- Two phone numbers under one WABA share a single recipient ledger, and two WABAs owned by one Business Manager share the same ledger.
- Two WABAs owned by the same Business Manager share a single recipient ledger.
- Two different Business Managers remain isolated even if they are connected to the same application.
- Two tenants cannot inspect or mutate one another's WABA ledger.
- Concurrent sends to different new recipients cannot exceed the configured tier.
- Concurrent sends to the same new recipient consume one unique-recipient slot.
- Repeated sends to a recipient already counted in the rolling window do not consume another slot.
- A recipient whose last qualifying send aged out is counted again.
- Customer-service-window traffic does not debit the unique-recipient ledger.
- Business-initiated sends outside the service window require a valid approved template.
- Invalid or client-forged service-window classification is rejected/ignored.
- Definite provider rejection releases only its own reservation.
- Ambiguous provider outcomes retain capacity until reconciled.
- A duplicate idempotency key cannot double-reserve or double-send.
- A provider status webhook can reconcile an ambiguous reservation idempotently.
- HMAC key rotation does not create duplicate recipient identities within the active retention window.
- Missing WABA identity or tier configuration fails safely when enforcement is enabled.
- Rolling-window boundary and UTC/time-zone behavior are deterministic under a fake clock.

## Release gate

This control remains a production blocker until the send contract, service-window classification, migration, atomic reservation lifecycle, reconciliation, tier configuration, and concurrency/tenant-isolation tests are implemented and independently reviewed.

Official reference entry points (verify current rules and applicability before implementation):

- https://developers.facebook.com/docs/whatsapp/cloud-api/overview
- https://developers.facebook.com/docs/whatsapp/cloud-api/guides/send-messages
- https://developers.facebook.com/docs/whatsapp/cloud-api/guides/send-message-templates


## Current repository-specific prerequisite

The WhatsApp connect request accepts an optional `businessAccountId` supplied by the client. The connection flow now verifies a supplied WABA claim by calling Meta's `/{WABA_ID}/phone_numbers` edge, following bounded opaque-cursor pagination against the fixed Graph API host, and checking that the verified phone-number ID appears in the returned `data` list; it stores only `verifiedBusinessAccountId` in new metadata. It then reads the WABA's `whatsapp_business_manager_messaging_limit` field and stores the exact provider enum plus retrieval timestamp as an informational snapshot (`verifiedWabaMessagingLimit`); the value is not converted to a numeric cap or enforced locally. When the optional WABA ID is omitted, no verified WABA identity is stored. Existing `businessAccountId` metadata from older connections remains untrusted until reverified. This verifies WABA-to-phone-number membership, but does not yet establish the WABA's owning Business Manager identity. That parent-business relationship must also be provider-verified before ledger enforcement; the ledger partition must be the owning Business Manager, not merely the WABA.


## Current Meta source findings (checked 2026-12-20)

- The Graph API WABA object exposes `whatsapp_business_manager_messaging_limit`. Meta defines it as the maximum number of unique WhatsApp user phone numbers the Business Manager can message outside a customer-service window in a moving 24-hour period, shared across all phone numbers owned by the business. The current documented enum includes `TIER_50`, `TIER_250`, `TIER_2K`, `TIER_10K`, `TIER_100K`, `TIER_UNLIMITED`, and `UNTIERED`.
- Meta documents `GET /{WHATSAPP_BUSINESS_ACCOUNT_ID}/phone_numbers` as a Business Management API request and includes it in the WhatsApp Business Management API request limits. The connect flow now uses this endpoint to validate the submitted phone-number/WABA relationship and gates it with the `waba.phone_numbers` operation policy.
- References: https://developers.facebook.com/docs/graph-api/reference/whats-app-business-account/ and https://developers.facebook.com/docs/graph-api/overview/rate-limiting/.


Meta owner-relationship verification reference: https://developers.facebook.com/docs/graph-api/reference/business/owned_whatsapp_business_accounts/ (requires `whatsapp_business_management`, `business_management`, `whatsapp_business_messaging`, `public_profile`, a Business Manager ID, and an admin system-user access token).
