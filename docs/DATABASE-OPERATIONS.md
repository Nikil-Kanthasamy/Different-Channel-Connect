# Database backup, restore, and migration operations

This runbook is for PostgreSQL operators. Use a staging or isolated database for rehearsals; never point a restore command at the live application database.

## Before every production migration

1. Confirm the target database and application release.
2. Confirm a recent successful backup exists and that the backup file is stored in an access-controlled, encrypted location.
3. Take a fresh custom-format backup:
   ```sh
   pg_dump --format=custom --no-owner --no-acl \
     --file="$BACKUP_FILE" "$DATABASE_URL"
   ```
4. Verify the dump can be listed:
   ```sh
   pg_restore --list "$BACKUP_FILE" >/dev/null
   ```
5. Record the backup timestamp, file checksum, database identity, and application commit.
6. Check migration state, then deploy only committed migrations:
   ```sh
   npm run db:migrate:status
   npm run db:migrate:deploy
   npm run db:migrate:status
   ```

Do not use `prisma db push` against a database with application data. The migration deploy command is the supported production schema-change path.

## Restore rehearsal

Restore into a newly created, isolated database. The restore target must not be the source database:

```sh
createdb "$RESTORE_DATABASE_NAME"
pg_restore --exit-on-error --no-owner --no-acl \
  --dbname="$RESTORE_DATABASE_URL" "$BACKUP_FILE"
```

Use `pg_dump` and `pg_restore` clients compatible with the source/target PostgreSQL major version. A newer client can emit server settings unsupported by an older server; the CI rehearsal deliberately uses the PostgreSQL 16 client image for its PostgreSQL 16 service.

Then:

- Run `npx prisma migrate status --schema ../../prisma/schema.prisma` with `DATABASE_URL` set to the restore target.
- Verify representative tenant, user, session, account, conversation, and message records.
- Verify critical indexes and foreign-key constraints.
- Start the application against the restored database in an isolated environment and exercise login, inbox reads, and a harmless provider readiness check.
- Record duration, errors, row-count comparisons, and any missing external dependencies.

A successful CI restore rehearsal proves that the scripted backup/restore path works for the synthetic CI database only. It does not validate a customer or operator's actual populated database, backups, object storage, or provider credentials. Before production rollout, rehearse with a recent backup of the actual target database in a separate environment.

## Recovery guidance

Prefer a forward corrective migration when the schema change can be safely repaired. Restoring a database can discard writes made after the backup and must be treated as a recovery decision, not an automatic migration rollback. Coordinate application write pausing, database restore, object-storage recovery, and provider/webhook replay before restoring. Never overwrite the source database during a rehearsal.

The repository's committed migrations currently include the initial schema and incremental session expiry, connection-attempt expiry, and email-sync retry-backoff migrations. Review each migration before deployment and preserve the pre-migration backup until post-deployment validation is complete.
