# PostgreSQL backup and restore rehearsal

This runbook describes a logical PostgreSQL backup and a restore rehearsal into a separate, disposable database. It is not a substitute for your database provider's automated backups, point-in-time recovery (PITR), or infrastructure-specific disaster-recovery procedure.

The application requires PostgreSQL 16 or newer. Use PostgreSQL 16+ client tools (pg_dump, pg_restore, and psql) compatible with the server major version. Run backups from a trusted operations environment with network access to the database. Do not place database credentials in shell history, command arguments, CI logs, or this repository.

## Before the rehearsal

- Identify the production database owner and an authorized operator. Obtain the required change approval and maintenance window.
- Confirm the database provider's backup retention, encryption-at-rest, PITR window, restore-point selection, and recovery-time/recovery-point objectives.
- Ensure the operator can create a separate empty restore database or isolated temporary PostgreSQL instance. Never use the production database as the restore target.
- Confirm sufficient secure storage for the backup and restored database. Restrict access to both; a logical dump contains application data and potentially personal information.
- Ensure the backup destination is encrypted and access-controlled. Use a secret manager or approved .pgpass/libpq service configuration for credentials; avoid embedding passwords in URLs saved to shell history.

## Create and verify a logical backup

Run from a secure shell. Set DATABASE_URL through your approved secret-injection mechanism; do not paste a production URL into a shared terminal transcript.

~~~sh
set -eu
umask 077
: "\${DATABASE_URL:?Set DATABASE_URL through the approved secret manager}"

BACKUP_FILE="dcc-postgres-$(date -u +%Y%m%dT%H%M%SZ).dump"

pg_dump --version
pg_dump --format=custom --no-owner --no-acl --file="$BACKUP_FILE" "$DATABASE_URL"

# Verify that the archive can be read and record a checksum alongside it.
pg_restore --list "$BACKUP_FILE" >/dev/null
sha256sum "$BACKUP_FILE" > "$BACKUP_FILE.sha256"

printf 'Backup archive: %s\n' "$BACKUP_FILE"
printf 'Checksum file: %s\n' "$BACKUP_FILE.sha256"
~~~

A successful pg_dump and archive listing verify that the dump was produced and is structurally readable; they do not prove that a restore will succeed. Store the archive and checksum in the approved encrypted backup location, separate from the production database and its credentials. Apply the organization's retention and access policies.

pg_dump creates a transactionally consistent logical snapshot of one database. It does not back up cluster-wide roles or other databases. Provision database roles and grants separately through the infrastructure's controlled process. If recovery requires point-in-time recovery or cluster-wide state, use and rehearse the database provider's supported backup/PITR workflow as well.

## Restore into an isolated database

Create a new, empty PostgreSQL 16+ database or isolated temporary instance using the normal infrastructure process. Set RESTORE_DATABASE_URL to that target through the approved secret mechanism. It must not point to production or to any database containing data that must be retained.

~~~sh
set -eu
: "\${RESTORE_DATABASE_URL:?Set RESTORE_DATABASE_URL to an isolated empty restore database}"
: "\${BACKUP_FILE:?Set BACKUP_FILE to the verified archive path}"

sha256sum --check "$BACKUP_FILE.sha256"
pg_restore --list "$BACKUP_FILE" >/dev/null

# Restores only into the explicitly supplied isolated target.
# --single-transaction ensures a failed restore does not leave a partial restore.
pg_restore --exit-on-error --single-transaction --no-owner --no-acl \
  --dbname="$RESTORE_DATABASE_URL" "$BACKUP_FILE"
~~~

Do not add --clean, --create, or a production connection string to this rehearsal command. Do not point it at the live database. If the restore fails, preserve the logs, discard/recreate only the isolated target through the approved process, investigate, and repeat.

## Validate the restored database

From apps/api, point the Prisma CLI at the isolated restored database using the approved environment configuration:

~~~sh
npm ci
npm run db:migrate:status
~~~

The migration status should report that the restored database is up to date. Do not run migrate deploy as a way to hide a failed or incomplete restore; investigate migration drift first.

Then perform application-level validation against the isolated environment:

- Confirm expected tables, indexes, foreign keys, and migration history are present.
- Compare agreed, non-sensitive record counts and business invariants against the backup point or pre-backup inventory.
- Start an isolated application instance with production-equivalent non-production secrets and endpoints; verify health, authentication, tenant isolation, and representative read/write workflows.
- Verify encrypted provider credentials can be decrypted using the retained keyring for the restored data. Never print credentials or decrypted payloads in logs.
- Confirm webhook receipts, outbound idempotency reservations, email sync checkpoints, and retry schedules are present and internally consistent.
- Record backup start/end time, snapshot time where available, archive size, checksum, restore duration, validation results, and any discrepancies.

Do not send real outbound messages, invoke live provider webhooks, or connect the restored application to production provider accounts during the rehearsal. Use provider sandboxes or mocks and isolated callback URLs.

## Acceptance and recovery readiness

A rehearsal is successful only when the isolated restore completes and the application-level checks pass. Record measured backup and restore durations and compare them with the service's approved RPO and RTO. A successful logical restore does not validate provider-managed PITR, cluster-role recovery, infrastructure failover, or the complete production disaster-recovery plan.

Repeat this rehearsal on a defined schedule and after material schema, encryption-key, or infrastructure changes. Keep evidence and remediation actions in the operations record. Before a real production recovery, obtain explicit incident/change authorization, select the recovery point, communicate expected data loss against the RPO, and follow the database provider's documented recovery process. Never experiment with destructive restore commands against production.
