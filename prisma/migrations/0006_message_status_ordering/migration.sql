-- Persist provider status ordering separately so concurrent callbacks can be
-- compared atomically by PostgreSQL. Backfill timestamps already stored in JSON.
ALTER TABLE "Message"
  ADD COLUMN IF NOT EXISTS "statusUpdatedAt" TIMESTAMP(3);

UPDATE "Message"
SET "statusUpdatedAt" = ((("metadata" ->> 'statusUpdatedAt')::timestamptz) AT TIME ZONE 'UTC')
WHERE "statusUpdatedAt" IS NULL
  AND jsonb_typeof("metadata") = 'object'
  AND ("metadata" ->> 'statusUpdatedAt') ~ '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d{1,3})?Z$';
