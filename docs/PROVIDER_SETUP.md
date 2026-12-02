# Provider setup checklist

## Gmail
1. Create a Google Cloud project and enable the Gmail API.
2. Configure the OAuth consent screen and test-user/publishing settings.
3. Create a web OAuth client and register the exact HTTPS redirect URI.
4. Configure GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, and GOOGLE_REDIRECT_URI.
5. Configure `OAUTH_STATE_SECRET` (at least 32 random characters) and `TOKEN_ENCRYPTION_KEY` (base64-encoded 32 random bytes); set `TOKEN_ENCRYPTION_KEY_ID` for key rotation.
   - Generate local development values with `openssl rand -hex 32` for `OAUTH_STATE_SECRET` and `openssl rand -base64 32` for `TOKEN_ENCRYPTION_KEY`.
6. Request least-privilege read/send scopes. The current adapter also uses Gmail modify scope for read-state/archive actions.
6. For push sync, configure Gmail watch with a Google Cloud Pub/Sub topic and grant Gmail permission to publish.
7. Renew watch subscriptions before expiry and retain history IDs for incremental sync.
8. Complete Google verification requirements for production scopes.

## Outlook / Microsoft 365
1. Register an app in Microsoft Entra ID.
2. Choose supported account types for the product.
3. Register the exact HTTPS redirect URI.
4. Add delegated Microsoft Graph Mail permissions needed for read/send.
5. Configure `MICROSOFT_CLIENT_ID`, `MICROSOFT_CLIENT_SECRET`, and `MICROSOFT_REDIRECT_URI`.
6. Configure `OAUTH_STATE_SECRET` and `TOKEN_ENCRYPTION_KEY` as described in the Gmail section.
7. Use the implemented authorization-code flow with PKCE, signed state, and one-time server-persisted OAuth attempts.
8. Configure Graph change-notification subscriptions.
9. Renew subscriptions and use delta queries to recover missed changes.
10. Request admin consent when tenant policy requires it.

## Other email providers
- Prefer OAuth when supported.
- IMAP/SMTP is an optional compatibility adapter.
- Require TLS and encrypt credentials.
- Prevent SSRF: do not allow arbitrary user-supplied outbound hostnames without validation and controlled egress.
- Test folders, MIME parsing, threading, attachment limits, and authentication.

## Social channels through Unipile
Configure UNIPILE_DSN, UNIPILE_ACCESS_TOKEN, and a public HTTPS UNIPILE_WEBHOOK_BASE_URL. Social provider connection and webhook worker endpoints are not implemented yet; configure credentials only after those flows are added. Complete hosted authentication for each account when available. Configure account-level webhook events and sender security lists. Confirm provider and Unipile terms permit the intended use.

## Production readiness
Register verified callback URLs, configure secret storage/key rotation, complete provider verification, and test refresh/revocation, reconnect, rate limits, duplicate events, webhook retries, and outages. Provide privacy notice, retention controls, and export/delete workflows.
