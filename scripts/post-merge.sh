#!/bin/bash
set -e
pnpm install --frozen-lockfile
# Syncing source must never apply an unreviewed schema diff to the configured DB.
echo "Dependencies installed. Review target schema and backup before applying migrations; see docs/migrations/MIGRATIONS_PENDING.md."
