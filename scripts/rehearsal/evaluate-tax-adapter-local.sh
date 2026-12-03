#!/usr/bin/env bash
# Disposable PostgreSQL 16 evaluation. Synthetic Stripe fixtures, no TCP or real credentials.
set -euo pipefail
repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
cd "$repo_root"
pg_bin=${NABYA_PG_BIN:-/usr/lib/postgresql/16/bin}
adapter_root=$(mktemp -d /tmp/nabya-reconstructed-adapter-XXXXXX)
mkdir -m 700 "$adapter_root/socket"
"$pg_bin/initdb" -D "$adapter_root/data" -U postgres --auth-local=trust --auth-host=reject --no-locale > "$adapter_root/init.log" 2>&1
trap 'if [ -f "$adapter_root/data/postmaster.pid" ]; then "$pg_bin/pg_ctl" -D "$adapter_root/data" -m fast stop > "$adapter_root/stop.log" 2>&1; fi' EXIT
"$pg_bin/pg_ctl" -D "$adapter_root/data" -l "$adapter_root/postgres.log" -o "-c listen_addresses='' -c unix_socket_directories='$adapter_root/socket' -c unix_socket_permissions=0700 -p 46129" start > "$adapter_root/start.log" 2>&1
"$pg_bin/psql" -h "$adapter_root/socket" -p 46129 -U postgres -d postgres -v ON_ERROR_STOP=1 -c 'CREATE ROLE nabya_adapter_fixture LOGIN' > "$adapter_root/provision.log"
"$pg_bin/createdb" -h "$adapter_root/socket" -p 46129 -U postgres -O nabya_adapter_fixture nabya_adapter_evaluation
printf 'Private local evaluation: %s\n' "$adapter_root"
env -i PATH="$PATH" NODE_ENV=test NABYA_RECONSTRUCTED_SOCKET_ROOT="$adapter_root/socket" scripts/node_modules/.bin/tsx --test artifacts/api-server/test/stripe-tax-collections.postgres.test.ts
