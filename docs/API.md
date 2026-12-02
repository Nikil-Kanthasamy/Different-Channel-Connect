# API surface (initial)

Base path: /api/v1

## Provider catalog
GET /providers

Returns supported provider IDs, auth methods, families, and declared capabilities.

## Capacity preflight
POST /providers/account-capacity/check

Request:
{
  "providerId": "gmail",
  "currentCount": 2,
  "requestedCount": 1
}

The endpoint is a preflight helper only. The eventual connection-creation service must repeat the capacity check inside a database transaction to prevent race conditions.

## Planned connection endpoints
- POST /agents/:agentId/channels/:provider/connect
- GET /agents/:agentId/channels
- GET /agents/:agentId/channels/:accountId
- POST /agents/:agentId/channels/:accountId/reconnect
- DELETE /agents/:agentId/channels/:accountId

## Planned communication endpoints
- GET /agents/:agentId/channels/:accountId/conversations
- GET /agents/:agentId/channels/:accountId/conversations/:conversationId/messages
- POST /agents/:agentId/channels/:accountId/conversations/:conversationId/messages
- GET /agents/:agentId/channels/:accountId/search
- GET /agents/:agentId/channels/:accountId/folders (email)
- POST /agents/:agentId/channels/:accountId/emails (email)
- POST /agents/:agentId/channels/:accountId/emails/:messageId/reply (email)
- POST /agents/:agentId/channels/:accountId/emails/:messageId/forward (email)

All planned endpoints require authentication, tenant/agent ownership checks, capability checks, request validation, rate limiting, and audit logging. They are not implemented by the initial provider-catalog scaffold yet.
