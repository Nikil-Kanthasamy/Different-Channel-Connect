# Different Channel Connect

A multi-account communications hub for messaging and email channels, built around an agent-scoped account model.

## Supported providers
- WhatsApp, Instagram, LinkedIn, Telegram (Unipile integration)
- Gmail (Google OAuth / Gmail API)
- Outlook / Microsoft 365 (Microsoft OAuth / Microsoft Graph)
- Other email providers through an optional IMAP/SMTP adapter

Each provider is designed to support at least four connected accounts per agent. The account limit is configurable rather than hard-coded as a ceiling.

## Current implementation status
This branch contains the initial product specification, architecture, provider setup guides, PostgreSQL/Prisma data model, local infrastructure template, and a small TypeScript API scaffold.

**Not yet production-ready:** OAuth callback flows, token encryption/KMS, actual Unipile/Gmail/Graph/IMAP adapters, webhook workers, authenticated account/conversation endpoints, message sending, and the React UI still need implementation and provider credentials. The current API catalog and capacity check are scaffolding, not live account connections.

## Quick start (API scaffold)
1. Copy \`.env.example\` to \`.env\` and fill local values.
2. Start dependencies: \`docker compose up -d\`.
3. Install API dependencies: \`cd apps/api && npm install\`.
4. Run the API: \`npm run dev\`.
5. Check \`GET http://localhost:4101/health\` and \`GET http://localhost:4101/api/v1/providers\`.

The API currently has no authentication or persistence middleware; do not expose it publicly or use it with real accounts yet.

## Documentation
- [Product requirements](docs/PRODUCT_REQUIREMENTS.md)
- [Architecture](docs/ARCHITECTURE.md)
- [Provider setup](docs/PROVIDER_SETUP.md)
- [Initial API surface](docs/API.md)
- [Prisma data model](prisma/schema.prisma)

## Security baseline
Use HTTPS, least-privilege OAuth scopes, encrypted provider credentials, strict tenant/agent/account authorization, webhook verification, idempotent sends, audit logging, and provider rate limits. Never commit real secrets.
