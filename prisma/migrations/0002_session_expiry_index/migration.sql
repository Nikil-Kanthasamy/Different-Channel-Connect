-- Add an index for global expired-session scans performed by the cleanup worker.
CREATE INDEX "Session_expiresAt_idx" ON "Session"("expiresAt");
