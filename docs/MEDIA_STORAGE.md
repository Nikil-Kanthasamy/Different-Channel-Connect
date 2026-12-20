# Shared media storage

## Supported modes

Instagram, WhatsApp, and Telegram attachment storage now use the same `MediaStorage` interface:

- `local` (default): private filesystem storage. Suitable for development or a single API instance with a persistent private volume.
- `s3`: AWS Signature Version 4 requests to AWS S3 or an S3-compatible HTTPS object store. This is the shared-storage option for multi-instance deployments.

All providers use opaque UUID object keys. Download routes first authorize the attachment through the owning tenant and provider, then read the private object. The storage interface supports put/get/delete; webhook rollback paths delete objects when the corresponding database transaction does not commit.

## Configuration

Set the storage mode independently for each provider. Do not set production credentials in source control.

| Provider | Mode variable | Default local directory |
|---|---|---|
| Instagram | `INSTAGRAM_MEDIA_STORAGE` | `INSTAGRAM_MEDIA_DIR` |
| WhatsApp | `WHATSAPP_MEDIA_STORAGE` | `WHATSAPP_MEDIA_DIR` |
| Telegram | `TELEGRAM_MEDIA_STORAGE` | `TELEGRAM_MEDIA_DIR` |

For `s3`, configure the provider-specific variables:

- `*_MEDIA_S3_ENDPOINT`: HTTPS endpoint, no embedded credentials, query, or fragment.
- `*_MEDIA_S3_BUCKET`: bucket name.
- `*_MEDIA_S3_REGION`: signing region.
- `*_MEDIA_S3_ACCESS_KEY` and `*_MEDIA_S3_SECRET_KEY`: least-privilege credentials.

The full variable names are listed in `.env.example`.

## Production requirements

- Use a private bucket with public access blocked and default server-side encryption enabled (prefer the provider's KMS-managed key where available).
- Grant the application only the bucket/object operations it needs; do not grant bucket administration.
- Keep credentials in the deployment secret manager, rotate them, and restrict access to the runtime identity.
- Use HTTPS endpoints and a storage service with durable, replicated data. Validate the bucket's lifecycle, backup, and restore policies independently.
- Configure the same storage mode, bucket, endpoint, and credentials on every API replica. Switching from local to S3 does not migrate existing local objects; migrate them and verify reads before changing the mode. The repository includes a dry-run-first copier: from `apps/api`, run `npm run media:migrate:s3` to inspect all referenced attachment objects, or `npm run media:migrate:s3 -- --execute` to copy and verify them. Use `--providers=whatsapp,telegram` (or another comma-separated subset) to limit the run. The command retains local files, skips byte-identical destination objects, refuses to overwrite conflicting objects, and verifies every copied object by reading it back.
- Do not point multiple production replicas at ephemeral local disks. Local mode is not shared across replicas.
- The current 20 MB download bound remains enforced while reading S3 objects. The object store's own lifecycle/retention policy must be configured separately; this code does not claim to implement a universal retention policy.

## Operational rollout

1. Provision a private bucket and least-privilege access.
2. Enable bucket default encryption and lifecycle/backup policies.
3. Set provider-specific `*_MEDIA_STORAGE=s3` and secrets in the deployment environment.
4. Deploy to a non-production environment and test inbound media, authenticated downloads, webhook rollback cleanup, and recovery-worker replay.
5. Migrate any existing local media objects before switching existing installations.
6. Verify restore procedures and monitoring before production rollout.

No bucket, credentials, or production storage has been provisioned by this repository change.


## Local-to-S3 migration command

The migration script pages through database attachment records in batches of 100. It copies only objects referenced by attachment rows for the selected providers; it does not delete local files or database rows.

Run from `apps/api` after configuring the source local directories and destination S3 credentials:

```sh
npm run media:migrate:s3
npm run media:migrate:s3 -- --providers=whatsapp,telegram
npm run media:migrate:s3 -- --execute
npm run media:migrate:s3 -- --providers=whatsapp,telegram --execute
```

The default is a dry run. Execute mode is idempotent: an identical object already in S3 is skipped; a different object under the same key is a hard error and is never overwritten. Each new copy is read back and SHA-256 verified. Local files are deliberately retained so operators can validate application reads after switching the configured storage mode. Run the command again after resolving any source or destination errors.
