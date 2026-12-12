-- Persist provider status ordering separately so concurrent callbacks can be
-- compared atomically by PostgreSQL. Backfill timestamps already stored in JSON.
ALTER TABLE "Message"
  ADD COLUMN IF NOT EXISTS "statusUpdatedAt" TIMESTAMP(3);

UPDATE "Message"
SET "statusUpdatedAt" = ((("metadata" ->> 'statusUpdatedAt')::timestamptz) AT TIME ZONE 'UTC')
WHERE "statusUpdatedAt" IS NULL
  AND jsonb_typeof("metadata") = 'object'
  AND ("metadata" ->> 'statusUpdatedAt') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,3})?Z$';
