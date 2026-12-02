# Different Channel Connect

A multi-account communications hub for messaging and email channels, built around an agent-scoped account model.

## Supported providers
- WhatsApp, Instagram, LinkedIn, Telegram (Unipile integration)
- Gmail (Google OAuth / Gmail API)
- Outlook / Microsoft 365 (Microsoft OAuth / Microsoft Graph)
- Other email providers through an optional IMAP/SMTP adapter

Each provider is designed to support at least four connected accounts per agent. The account limit is configurable rather than hard-coded as a ceiling.

## Current implementation status
This branch contains:
- Product requirements, architecture, provider setup documentation, and a provider overview UI.
- PostgreSQL/Prisma data model for tenants, agents, accounts, encrypted credentials, conversations, messages, attachments, sender rules, webhook events, sync cursors, and outbound idempotency.
- TypeScript API scaffold with provider catalog, configuration-readiness endpoint, and account-capacity policy endpoint.
- Gmail and Microsoft Graph adapter implementations for listing folders, listing conversations, reading thread messages, sending email, replying, reply-all, forwarding, marking read, and archiving. Adapters accept an injected access-token resolver.
- AES-256-GCM token encryption helpers and unit tests.
- Persistent tenant-scoped registration, login, logout, session authentication, agent management, and account-list API endpoints. Passwords use scrypt; opaque session tokens are stored as SHA-256 digests.
- Gmail and Outlook OAuth start/callback routes using PKCE, signed expiring state, one-time persisted OAuth attempts, encrypted token storage, and tenant/agent ownership checks.
- Local PostgreSQL and Redis Docker Compose services and GitHub Actions checks.

**Not yet production-ready:** Token refresh/access-token resolver, authenticated conversation/message endpoints, live Unipile adapters, webhook workers, inbound sync, production inbox UI, and end-to-end provider tests still need implementation and provider credentials. OAuth requires valid Google/Microsoft app credentials, `OAUTH_STATE_SECRET`, `TOKEN_ENCRYPTION_KEY`, and a reachable callback URL. The adapters are not yet wired into authenticated HTTP routes. The readiness endpoint only checks whether configuration values exist; it does not validate credentials or connectivity.

## Local development
1. Copy .env.example to apps/api/.env and fill local values.
2. Start dependencies from the repository root: docker compose up -d.
3. In terminal 1: cd apps/api && npm install && npm run dev.
4. In terminal 2: cd apps/web && npm install && npm run dev.
5. Open http://localhost:5173.
6. Check API health at http://localhost:4101/health.

Run `npm run db:push` in `apps/api` after setting `DATABASE_URL` to create/update the development schema. The API includes initial session authentication and tenant-scoped routes, but it is not yet hardened for public production deployment. Use HTTPS, rate limiting, secure deployment secrets, and a reviewed migration process before production.

## Documentation
- [Product requirements](docs/PRODUCT_REQUIREMENTS.md)
- [Architecture](docs/ARCHITECTURE.md)
- [Provider setup](docs/PROVIDER_SETUP.md)
- [Initial API surface](docs/API.md)
- [Prisma data model](prisma/schema.prisma)

## Security baseline
Use HTTPS, least-privilege OAuth scopes, encrypted provider credentials, strict tenant/agent/account authorization, webhook verification, idempotent sends, audit logging, and provider rate limits. Never commit real secrets.
