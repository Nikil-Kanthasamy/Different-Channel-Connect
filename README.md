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
- Product requirements and provider setup documentation.
- PostgreSQL/Prisma data model for tenants, agents, accounts, credentials, conversations, messages, attachments, sender rules, webhook events, sync cursors, and outbound idempotency.
- TypeScript API scaffold with provider catalog, configuration-readiness endpoint, and account-capacity policy endpoint.
- React/Vite provider overview dashboard.
- Local PostgreSQL and Redis Docker Compose services.

**Not yet production-ready:** OAuth authorization/callback flows, token encryption/KMS, actual Unipile/Gmail/Graph/IMAP adapters, webhook workers, authenticated account/conversation endpoints, message sending, inbox UI, and provider integration tests still need implementation and provider credentials. The readiness endpoint only checks whether configuration values exist; it does not validate credentials or connectivity.

## Local development
1. Copy .env.example to apps/api/.env and fill local values.
2. Start dependencies from the repository root: docker compose up -d.
3. In terminal 1: cd apps/api && npm install && npm run dev.
4. In terminal 2: cd apps/web && npm install && npm run dev.
5. Open http://localhost:5173.
6. Check API health at http://localhost:4101/health.

The API currently has no authentication or persistence middleware; do not expose it publicly or connect real accounts yet.

## Documentation
- [Product requirements](docs/PRODUCT_REQUIREMENTS.md)
- [Architecture](docs/ARCHITECTURE.md)
- [Provider setup](docs/PROVIDER_SETUP.md)
- [Initial API surface](docs/API.md)
- [Prisma data model](prisma/schema.prisma)

## Security baseline
Use HTTPS, least-privilege OAuth scopes, encrypted provider credentials, strict tenant/agent/account authorization, webhook verification, idempotent sends, audit logging, and provider rate limits. Never commit real secrets.
