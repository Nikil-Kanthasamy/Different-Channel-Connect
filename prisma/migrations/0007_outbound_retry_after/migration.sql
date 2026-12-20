-- Persist provider-requested retry windows for explicitly rejected outbound sends.
ALTER TABLE "OutboundDelivery"
  ADD COLUMN IF NOT EXISTS "retryAfterAt" TIMESTAMP(3);
