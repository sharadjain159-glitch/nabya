#!/usr/bin/env bash
# PREPARED ONLY. This must never be pointed at a production/shared cluster.
set -euo pipefail
umask 077
cd "$(dirname "$0")/../.."
[[ $# == 1 ]] || { echo "An approved manifest path is required" >&2; exit 2; }
[[ ${NABYA_REHEARSAL_CONFIRMATION:-} == 'PHYSICAL BACKUP OF APPROVED ISOLATED NONPRODUCTION ONLY' ]] ||
  { echo "Explicit isolated-rehearsal confirmation missing" >&2; exit 2; }
node scripts/rehearsal/preflight.mjs "$1"
[[ -n ${PGSERVICEFILE:-} && -f $PGSERVICEFILE && -n ${PGPASSFILE:-} && -f $PGPASSFILE ]] ||
  { echo "Reviewed external PostgreSQL service/password files are required; do not put credentials in the manifest" >&2; exit 2; }
read -r db resource major < <(node --input-type=module -e '
import {readFileSync} from "node:fs";
const m=JSON.parse(readFileSync(process.argv[1]));
console.log(m.isolation.databaseName, m.isolation.resourceId, m.backup.postgresMajor);
' "$1")
for tool in psql pg_basebackup pg_verifybackup; do
  command -v "$tool" >/dev/null || { echo "Required PostgreSQL tool missing" >&2; exit 2; }
  [[ $("$tool" --version | grep -Eo '[0-9]+' | head -1) == "$major" ]] ||
    { echo "PostgreSQL client major differs from reviewed cluster major" >&2; exit 2; }
done
# Do not inherit the app's default database routing or password.
unset DATABASE_URL PGHOST PGPORT PGUSER PGDATABASE PGPASSWORD PGSERVICE PGOPTIONS
args=(-X -qAt -w -v ON_ERROR_STOP=1 -v "expected_database=$db" -v "resource_id=$resource")
for service in nabya_rehearsal_source nabya_rehearsal_replication; do
  psql "${args[@]}" --dbname="service=$service" -f docs/rehearsal/guard.sql >/dev/null
done
source_id=$(psql "${args[@]}" --dbname=service=nabya_rehearsal_source -c 'SELECT system_identifier FROM pg_control_system()')
backup_id=$(psql "${args[@]}" --dbname=service=nabya_rehearsal_replication -c 'SELECT system_identifier FROM pg_control_system()')
[[ -n $source_id && $source_id == "$backup_id" ]] ||
  { echo "Replication service does not identify the approved source cluster" >&2; exit 2; }
tablespaces=$(psql "${args[@]}" --dbname=service=nabya_rehearsal_source -c "SELECT count(*) FROM pg_tablespace WHERE spcname NOT IN ('pg_default','pg_global')")
[[ $tablespaces == 0 ]] || { echo "User tablespaces need a separately reviewed restore mapping" >&2; exit 2; }
unapproved=$(psql "${args[@]}" --dbname=service=nabya_rehearsal_source -c "SELECT count(*) FROM pg_database WHERE datname NOT IN ('postgres','template0','template1') AND datname !~ '^nabya_rehearsal_[a-z0-9_]+$'")
[[ $unapproved == 0 ]] || { echo "Cluster contains databases outside the approved rehearsal naming scope" >&2; exit 2; }
out=.local/nabya-rehearsal/physical-basebackup
[[ ! -e $out && ! -L .local/nabya-rehearsal ]] ||
  { echo "Backup output already exists or parent is a symlink; refusing overwrite" >&2; exit 2; }
mkdir -p .local/nabya-rehearsal
pg_basebackup --dbname=service=nabya_rehearsal_replication --pgdata="$out" \
  --format=plain --wal-method=stream --checkpoint=spread --manifest-checksums=SHA256 --no-password
pg_verifybackup "$out"
echo "Physical backup manifest verified. Restore and release compatibility have NOT been executed."
