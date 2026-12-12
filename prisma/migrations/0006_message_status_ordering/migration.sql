-- Persist provider status ordering separately so concurrent callbacks can be
-- compared atomically by PostgreSQL. Backfill only timestamps that PostgreSQL
-- can parse; malformed legacy JSON metadata must not block the schema migration.
ALTER TABLE "Message"
  ADD COLUMN IF NOT EXISTS "statusUpdatedAt" TIMESTAMP(3);

UPDATE "Message"
SET "statusUpdatedAt" = CASE
  WHEN pg_input_is_valid("metadata" ->> 'statusUpdatedAt', 'timestamptz')
    THEN (("metadata" ->> 'statusUpdatedAt')::timestamptz AT TIME ZONE 'UTC')
  ELSE NULL
END
WHERE "statusUpdatedAt" IS NULL
  AND jsonb_typeof("metadata") = 'object'
  AND ("metadata" ->> 'statusUpdatedAt') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,3})?Z$';
