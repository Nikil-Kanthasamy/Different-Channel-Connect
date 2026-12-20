# Provider quota source register

Reviewed: 2026-12-20. This is an operator verification checklist, not a set of default production limits. Provider policies change, and the actual allowance can depend on the project, app approval, tenant, account, product tier, or mail host. Confirm the current value in the provider dashboard before enabling an enforcement policy.

## Google Gmail API

Official source: [Gmail API and MCP server quotas](https://developers.google.com/workspace/gmail/api/guides/quotas).

The published REST API model includes per-project and per-user-per-project quota-unit windows. The currently published standard values are 1,200,000 units per minute per project and 6,000 units per minute per user per project; verify the effective quota in the specific Google Cloud project's Quotas & System Limits page.

Published method-cost snapshot for the operations this adapter uses:

| Adapter operation key | Documented quota units/request |
|---|---:|
| `labels.list` | 1 |
| `profile.get` | 1 |
| `history.list` | 2 |
| `threads.list` | 10 |
| `threads.get.metadata` | 40 |
| `threads.get.full` | 120 |
| `messages.get.metadata` | 20 |
| `messages.get.full` (also `raw`/full-content forms) | 60 |
| `attachments.get` | 20 |
| `messages.modify` | 5 |
| `threads.modify` | 10 |
| `messages.send` | 100 |

The adapter now distinguishes `full`/`raw` from `metadata`/`minimal` read formats so operator policies can use these different costs. Google documents these as quota-unit costs, not a guarantee that every project's configured allowance is identical. Re-check the linked source and Cloud Console before provisioning. Gmail can also return quota-exhaustion HTTP 403 responses; ordinary permission-denied 403 responses must not be treated as quota throttling.

## Microsoft Graph

Official sources: [Throttling guidance](https://learn.microsoft.com/en-us/graph/throttling) and [service-specific throttling limits](https://learn.microsoft.com/graph/throttling-limits).

Graph evaluates multiple concurrent limits whose scope and threshold vary by service, request type, app, and tenant. The service-specific limits are subject to change; there is no safe universal application-wide number for this integration. Use tenant/app/resource budgets only when verified for the relevant Graph workload, and always honor the response `Retry-After` header. The local quota engine is a guardrail, not a replacement for Graph's adaptive throttling.

## Meta: WhatsApp and Instagram

Official sources: [Graph API platform rate limits](https://developers.facebook.com/docs/graph-api/overview/rate-limiting), [WhatsApp Business Account reference](https://developers.facebook.com/docs/graph-api/reference/whats-app-business-account/), and [WhatsApp Cloud API overview](https://developers.facebook.com/documentation/business-messaging/whatsapp/overview).

- WhatsApp Business Management API request limits apply only to the management endpoints listed by Meta; the published default and active-WABA figures must not be copied onto message-send endpoints.
- WhatsApp messaging throughput, WABA unique-recipient messaging tiers, and management API request limits are distinct controls. The `whatsapp_business_manager_messaging_limit` field describes unique recipient phone numbers over a moving 24-hour period shared across the business. The current request-count quota gate does **not** implement unique-recipient deduplication or service-window semantics; keep that tier control separately monitored and enforce it with a purpose-built recipient ledger before relying on it.
- Meta documents `GET /{WHATSAPP_BUSINESS_ACCOUNT_ID}/phone_numbers` as a WhatsApp Business Management API endpoint subject to its management request limits. The connection flow now gates this lookup as `waba.phone_numbers` and verifies that the submitted phone-number ID appears in the WABA's returned `data` before persisting `verifiedBusinessAccountId`. This membership check does not yet verify the owning Business Manager identity.
- Meta documents `GET /{BUSINESS_ID}/owned_whatsapp_business_accounts` to list WABAs owned by a Business Manager. It requires `business_management` and an admin system-user access token in addition to WhatsApp permissions. The current connection flow does not provision this separate credential or verify the parent-business relationship; that remains a release blocker. The Business Manager identity must be established from this provider-verified relationship before recipient-ledger partitioning.
- The current WABA object reference exposes `whatsapp_business_manager_messaging_limit`, with documented enum values `TIER_50`, `TIER_250`, `TIER_2K`, `TIER_10K`, `TIER_100K`, `TIER_UNLIMITED`, and `UNTIERED`. Meta describes this allowance as shared across all phone numbers owned by the business, not merely one phone number or necessarily one WABA. The future ledger must therefore partition by the provider-verified owning Business Manager identity; a WABA-only partition is insufficient when a business owns multiple WABAs. Preserve the exact provider enum and fail closed on unknown values rather than guessing a numeric limit.
- The connect route now also reads `GET /{WABA_ID}?fields=id,whatsapp_business_manager_messaging_limit` after verifying phone-number membership. It stores the exact provider enum and retrieval timestamp as informational metadata, behind the `waba.details` quota gate. This snapshot is not the recipient ledger, is not translated into a numeric cap, and must be refreshed before any future enforcement decision.
- Instagram Platform non-messaging calls use an app/user rolling 24-hour model tied to impressions. Messaging endpoints have separate per-professional-account and API-specific limits; Meta documents a 2 calls/second limit for the Conversations API. Do not apply the non-messaging formula to messaging sends or reactions.
- Use the Meta App Dashboard and the actual WABA/Instagram professional account to verify limits. The current `messages.send`, `messages.react`, and `media.upload` operation keys are request-budget hooks, not claims that these APIs share one common limit.

## Telegram Bot API

Official source: [Telegram Bots FAQ](https://core.telegram.org/bots/faq).

Telegram's published guidance distinguishes one message per second in a single chat, 20 messages per minute in a group, and approximately 30 messages per second for free bulk broadcasts. Paid broadcasts are a separate opt-in with Stars billing and eligibility requirements; this application does not enable paid broadcasts. The current adapter gate supplies the chat ID as resource identity. Group/broadcast policy differences still need operator-aware classification and must not be approximated by one universal bot-wide cap.

## LinkedIn

Official source: [LinkedIn API rate limiting](https://learn.microsoft.com/en-us/linkedin/shared/api-guide/concepts/rate-limits).

LinkedIn uses daily application-level and member-level limits, which vary by endpoint. Standard numeric values are not published in the general documentation; the developer portal's Analytics view shows the app's endpoint usage and assigned limit. Provision member-post, organization-post, and organization-media budgets only after checking the actual approved app and endpoints.

## Unipile

Official sources: [Rate limits](https://developer.unipile.com/v2.0/docs/rate-limits) and [provider limits and restrictions](https://developer.unipile.com/v2.0/docs/provider-limits-and-restrictions).

Unipile can apply per-account, all-methods, and route-specific limits, with up to two independent windows per rule; provider-side limits remain separate. Values are visible in the Unipile Dashboard under Configuration → Rate limits. Unipile's own 429 type `api/too_many_requests` includes retry guidance; `provider/too_many_requests` means the upstream provider throttled the request and does not provide the same reliable reset semantics. The local engine is supplementary and does not model every Unipile multi-window rule exactly.

## IMAP and SMTP

There is no universal quota for arbitrary IMAP/SMTP hosts. Operators must obtain the applicable concurrent-connection, message-send, recipient, bandwidth, and rolling-window restrictions from the mailbox provider or mail-server administrator. The adapter's application scope uses the configured server hostname; account scope uses the connected mailbox identity. Treat the host's own 4xx responses and server-specific retry guidance as authoritative.

## Provisioning gate

Before changing `PROVIDER_QUOTA_MODE` from `shadow` to `enforce` for any provider:

1. Record the provider dashboard limit, scope, reset/window semantics, and date verified.
2. Map the limit to the actual operation and identity dimensions; do not assume all provider resources share a bucket.
3. Confirm operation costs, including format-dependent costs and multi-recipient or batch behavior.
4. Run shadow mode against representative production-like traffic and compare the Redis outcome counters with provider dashboards.
5. Start with conservative, explicitly approved policies and keep reactive provider 429 handling enabled.

Do not enable a policy solely from the illustrative JSON in `PROVIDER_QUOTAS.md`.