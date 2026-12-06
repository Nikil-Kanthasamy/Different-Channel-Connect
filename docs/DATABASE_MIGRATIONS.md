# Database migrations

The shared Prisma schema lives at `prisma/schema.prisma`. Production schema changes must be represented by committed SQL migrations; do not use `prisma db push` against production.

## Creating the initial migration

The repository currently has no migration history. Generate the initial SQL from the current schema in a development environment:

```sh
cd apps/api
npm install
npm run db:migrate:initial
```

This invokes Prisma's schema diff from an empty PostgreSQL database and writes `prisma/migrations/0001_initial/migration.sql` plus the PostgreSQL migration lock file. Review the generated SQL carefully and commit both files. CI also generates this migration from the current schema, uploads the SQL and migration lock file as a 14-day `initial-prisma-migration` workflow artifact for review, applies it to a fresh PostgreSQL 16 service database, and verifies the migration status. Download the artifact from the successful GitHub Actions run and review the SQL before committing it. This catches SQL generation and clean-install failures, but it does not replace a manual SQL review or upgrade rehearsal against a restored copy of an existing database.

**Do not run this initial migration against a database that already contains application data.** The generated SQL creates the full schema and is intended for a new empty database.

## Existing databases that were created with db push

For an existing database, first generate and review the initial migration as above. Compare the live database schema with the migration's expected schema and resolve any drift manually. Only after confirming the existing database already matches the initial migration, baseline it without executing the create-table SQL:

```sh
cd apps/api
npx prisma migrate resolve --applied 0001_initial --schema ../../prisma/schema.prisma
npm run db:migrate:status
```

Do not mark the migration as applied if the live schema differs. Back up the database and rehearse the baseline procedure on a restored copy first.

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
