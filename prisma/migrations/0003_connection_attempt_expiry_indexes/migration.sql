-- Index expiration timestamps for scheduled cleanup of one-time connection attempts.
CREATE INDEX "OAuthAttempt_expiresAt_idx" ON "OAuthAttempt"("expiresAt");
CREATE INDEX "UnipileConnectionAttempt_expiresAt_idx" ON "UnipileConnectionAttempt"("expiresAt");
