-- Keep OAuth callback tokens encrypted while mailbox profile lookup is retried.
ALTER TABLE "OAuthAttempt"
  ADD COLUMN IF NOT EXISTS "accessTokenCipher" BYTEA,
  ADD COLUMN IF NOT EXISTS "refreshTokenCipher" BYTEA,
  ADD COLUMN IF NOT EXISTS "tokenExpiresAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "tokenScopes" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
