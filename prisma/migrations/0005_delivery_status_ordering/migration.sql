-- Track provider event time separately from webhook receipt/update time.
ALTER TABLE "OutboundDelivery"
  ADD COLUMN "statusUpdatedAt" TIMESTAMP(3);
