# Database migrations

The shared Prisma schema lives at `prisma/schema.prisma`. This branch requires PostgreSQL 16 or newer; migration `0006_message_status_ordering` uses PostgreSQL 16's `pg_input_is_valid` to safely validate legacy timestamp values before casting. Production schema changes must be represented by committed SQL migrations; do not use `prisma db push` against production.

## Initial migration (committed)

The initial PostgreSQL migration is committed at `prisma/migrations/0001_initial/migration.sql`, with `prisma/migrations/migration_lock.toml`. It was generated from the shared Prisma schema using `prisma migrate diff --from-empty`. The SQL creates the application's enums, tables, indexes, and foreign keys; it contains no data backfill or destructive table drops. The follow-up `0002_session_expiry_index` migration adds an index on `Session.expiresAt` to support bounded expired-session cleanup scans.

For a new empty database, apply the committed migration with:

```sh
cd apps/api
npm run db:migrate:deploy
npm run db:migrate:status
```

CI applies all committed migrations in order to a fresh PostgreSQL 16 service database and verifies the migration status. It also uploads the committed migration SQL files and migration lock file as a 14-day `prisma-migrations` workflow artifact. The artifact is useful for independent review, but the committed migration remains the source of truth. The SQL was manually reviewed and clean-install validation is automated; an upgrade rehearsal against a restored copy of an existing database is still required before production rollout.

**Do not run this initial migration against a database that already contains application data.** It creates the full schema and is intended for a new empty database.

## Existing databases that were created with db push

For an existing database, first generate and review the initial migration as above. Compare the live database schema with the migration's expected schema and resolve any drift manually. Only after confirming the existing database already matches the initial migration, baseline it without executing the create-table SQL:

```sh
cd apps/api
npx prisma migrate resolve --applied 0001_initial --schema ../../prisma/schema.prisma
npm run db:migrate:status
```

Do not mark the migration as applied if the live schema differs. Back up the database and rehearse the baseline procedure on a restored copy first. For a database that already matches `0001_initial` but has not been baselined, mark only `0001_initial` as applied, then use `npm run db:migrate:status` and `npm run db:migrate:deploy` to apply later migrations such as `0002_session_expiry_index`. Never mark a later migration as applied unless its SQL changes are already present in the live schema.

## Subsequent schema changes

Create a migration from a development database using:

```sh
cd apps/api
npx prisma migrate dev --create-only --name describe_the_change --schema ../../prisma/schema.prisma
```

Review the generated SQL for data-loss risks, lock duration, indexes, foreign keys, and backfill requirements. Test both upgrade and recovery procedures on a disposable database. Commit the migration directory with the schema change.

Before release, deploy migrations as a separate controlled release step:

```sh
cd apps/api
npm run db:migrate:status
npm run db:migrate:deploy
npm run db:migrate:status
```

`migrate deploy` applies only committed migrations; it does not generate migrations. Keep database backups and a tested recovery plan. Do not run `migrate dev` or `db push` in production.
