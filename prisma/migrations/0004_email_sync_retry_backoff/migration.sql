-- Persist email synchronization retry backoff across API process restarts.
ALTER TABLE "ChannelAccount"
  ADD COLUMN "syncRetryAttempts" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "syncRetryAt" TIMESTAMP(3);

CREATE INDEX "ChannelAccount_status_syncRetryAt_lastSyncAt_idx"
  ON "ChannelAccount"("status", "syncRetryAt", "lastSyncAt");
