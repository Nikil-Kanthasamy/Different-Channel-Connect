-- Track provider event time separately from webhook receipt/update time.
-- IF NOT EXISTS supports schema-first CI rehearsals as well as normal migration order.
ALTER TABLE "OutboundDelivery"
  ADD COLUMN IF NOT EXISTS "statusUpdatedAt" TIMESTAMP(3);
