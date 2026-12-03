# Applying this release's database changes in Replit

Use the existing `release/replit-live-readiness` branch. This procedure covers schema preparation and review; it does not enable LIVE checkout. The source manifest guard verifies the engineering release independently of the target migration.

## Inspect development first

After pulling the release branch and installing its frozen lockfile:

```sh
pnpm --filter @workspace/api-server run schema:release
```

This command reads catalog metadata in a read-only transaction. It checks all exported application tables for required columns/types/nullability, named constraints and valid indexes. It also rejects a default on historical payment mode. Exit 2 means missing or mismatched structures; exit 1 means the check could not run. Neither changes the database.

A clean result is not exact schema equivalence: check constraint expressions, index key definitions, ordinary column defaults, additional objects and row compatibility still need review in the generated SQL. Do not add/drop objects solely to silence this report.

The workspace Shell normally points at Replit's development database. Its keys, commission setting and payment counts are not evidence of production state. Do not paste database URLs or secret values into chat. Do not replace the workspace DATABASE_URL with a production URL to run development schema tools.

If development is missing objects, preserve a recovery point and review the development schema changes before applying them. The repository's `push-force` is for disposable local test databases. The older review-only SQL files are separate historical deltas, not an ordered migration chain for arbitrary targets. Do not execute the whole directory as a migration batch.

## Review production changes through Publishing

For a Replit-managed database:

1. Confirm the existing production database and its recovery point in the Database tool.
2. Open Publishing and begin Publish/Republish to reach the database review stage. Replit compares the actual development and production databases, rather than the TypeScript schema files.
3. Read **Generated migrations to apply to production database**. Preserve the exact SQL for review. Do not select options that remove existing rows or replace production with development schema/data. Resolve any drop, rename, type change or duplicate conflict before proceeding; historical payments must keep their modes and amounts.
4. Replit validates the proposed migration on a production copy. Use its preview to verify affected functionality after the source release review is complete. External integrations used by a preview can still affect external systems; use their TEST configuration for payment rehearsals.
5. Approve and publish only after the exact diff and application release are verified. Replit applies the reviewed migration after the build and before promotion. The source release guard permits compilation only for the validated source manifest; it cannot approve the target SQL. Production startup also checks required schema before accepting requests.

Never add schema pushes to build/start commands. A database hosted outside Replit needs its own migration process; the managed Publish procedure does not apply to it.

Official references: [Publish database changes](https://docs.replit.com/features/data-and-storage/publish-database-changes), [development and production](https://docs.replit.com/features/data-and-storage/development-and-production), [data recovery](https://docs.replit.com/features/data-and-storage/data-recovery).
