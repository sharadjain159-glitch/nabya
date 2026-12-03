#!/usr/bin/env python3
"""Authorized synthetic-only rehearsal. Never reads app connection variables.

Derived schema is current offline schema minus saved additions, NOT a verified
production baseline. No application processes, Stripe SDKs or notification jobs.
"""
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import time
import uuid

ROOT = Path(__file__).resolve().parents[2]
SAFE_ENV = {"PATH": os.environ["PATH"], "HOME": str(Path.home()), "LANG": "C.UTF-8"}
RUN = ROOT / ".local" / ("nabya-synthetic-" + str(uuid.uuid4())[:8])
DB = "nabya_rehearsal_synthetic"
RESOURCE = str(uuid.uuid4())
RESULTS = []
PROCESSES = []


def command(args, check=True):
    p = subprocess.run([str(a) for a in args], cwd=ROOT, env=SAFE_ENV,
                       text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    with (RUN / "execution.log").open("a") as f:
        f.write("$ " + " ".join(map(str, args)) + "\n" + p.stdout)
    if check and p.returncode:
        raise RuntimeError(f"Command failed ({p.returncode}): {args[0]}; see execution.log")
    return p


def passed(name):
    RESULTS.append({"check": name, "result": "PASS"})
    print("PASS:", name, flush=True)


def start(data, socket):
    socket.mkdir(mode=0o700, exist_ok=True)
    # TCP is disabled; private socket directory is accessible only to this user.
    opts = f"-c listen_addresses='' -c unix_socket_directories='{socket}' -p 55439"
    command(["pg_ctl", "-D", data, "-l", RUN / (data.name + ".log"),
             "-o", opts, "-w", "start"])
    PROCESSES.append(data)


def sql(socket, text, check=True):
    path = RUN / ("query-" + str(uuid.uuid4())[:8] + ".sql")
    path.write_text(text)
    return command(["psql", "-X", "-qAt", "-w", "-h", socket, "-p", "55439",
                    "-U", "runner", "-d", DB, "-v", "ON_ERROR_STOP=1",
                    "-v", f"expected_database={DB}", "-v", f"resource_id={RESOURCE}",
                    "-f", path], check)


def guarded(text):
    return "\\i docs/rehearsal/guard.sql\n" + text


def assert_sql(socket, name, expression):
    value = sql(socket, guarded("SELECT (" + expression + ")::text;")).stdout.strip()
    if value != "true":
        raise RuntimeError(name + ": assertion did not return true")
    passed(name)


def capture(socket):
    invariants = command(["node", "scripts/rehearsal/emit-invariants.mjs"]).stdout
    return sql(socket, guarded(invariants)).stdout


def metadata(socket):
    return sql(socket, """SELECT json_build_object(
      'columns',(SELECT json_agg(x ORDER BY table_name,ordinal_position) FROM
        (SELECT table_name,column_name,udt_name,is_nullable,column_default
         ,ordinal_position FROM information_schema.columns
         WHERE table_schema='public' AND table_name LIKE 'marketplace_%') x),
      'constraints',(SELECT json_agg(x ORDER BY tablename,conname) FROM
        (SELECT r.relname tablename,c.conname,c.contype,pg_get_constraintdef(c.oid) def
         FROM pg_constraint c JOIN pg_class r ON r.oid=c.conrelid
         JOIN pg_namespace n ON n.oid=r.relnamespace WHERE n.nspname='public'
         AND r.relname LIKE 'marketplace_%') x),
      'indexes',(SELECT json_agg(x ORDER BY tablename,indexname) FROM
        (SELECT tablename,indexname,indexdef FROM pg_indexes
         WHERE schemaname='public' AND tablename LIKE 'marketplace_%') x)
    )::text;""").stdout.strip()


def fixture(socket, table, overrides):
    # Required fields derive from actual schema. Every value is synthetic.
    columns = json.loads(sql(socket, f"""SELECT json_agg(x) FROM
      (SELECT column_name,udt_name,is_nullable,column_default FROM information_schema.columns
       WHERE table_schema='public' AND table_name='{table}' ORDER BY ordinal_position) x;""").stdout)
    values = {}
    for c in columns:
        if c["column_name"] in overrides:
            values[c["column_name"]] = overrides[c["column_name"]]
        elif c["is_nullable"] == "NO" and c["column_default"] is None:
            typ = c["udt_name"]
            values[c["column_name"]] = ("{}" if typ == "jsonb" else
                "2026-01-01T00:00:00Z" if typ in ("timestamptz", "timestamp") else
                False if typ == "bool" else 1 if typ in ("int4", "int8", "numeric") else
                "synthetic_" + c["column_name"])
    def literal(value):
        if value is None:
            return "NULL"
        return "'" + str(value).lower().replace("'", "''") + "'"
    names = ",".join('"' + k + '"' for k in values)
    vals = ",".join(literal(v) for v in values.values())
    sql(socket, f'INSERT INTO public."{table}" ({names}) VALUES ({vals});')


def main():
    os.umask(0o077)
    for tool in ("initdb", "postgres", "psql", "pg_ctl", "pg_basebackup",
                 "pg_verifybackup", "pg_dump", "pg_restore", "node"):
        if not shutil.which(tool):
            raise RuntimeError("Required local tool absent: " + tool)
    if os.getuid() == 0:
        raise RuntimeError("PostgreSQL cannot run as root")
    RUN.mkdir(parents=True, mode=0o700)
    print("Evidence:", RUN.relative_to(ROOT), flush=True)
    for tool in ("postgres", "pg_basebackup", "pg_restore"):
        if "16." not in command([tool, "--version"]).stdout:
            raise RuntimeError("PostgreSQL 16 required")
    source, restore = RUN / "source", RUN / "restore"
    # Unix socket paths must remain short enough for PostgreSQL.
    sockets = Path("/tmp") / ("nabya-" + RUN.name[-8:])
    sockets.mkdir(mode=0o700)
    srcsock, dstsock = sockets / "s", sockets / "r"
    for data, socket in ((source, srcsock), (restore, dstsock)):
        command(["initdb", "-D", data, "-U", "runner",
                 "--auth-local=trust", "--auth-host=reject", "--no-instructions"])
        start(data, socket)
        command(["createdb", "-h", socket, "-p", "55439", "-U", "runner", DB])
    identifiers = []
    for socket in (srcsock, dstsock):
        identifiers.append(sql(socket, "SELECT system_identifier FROM pg_control_system();").stdout.strip())
        if sql(socket, "SELECT (current_setting('listen_addresses') = '')::text;").stdout.strip() != "true":
            raise RuntimeError("TCP must be disabled")
        passed("TCP disabled on " + socket.name)
    if identifiers[0] == identifiers[1]:
        raise RuntimeError("Initial engines not independent")
    passed("Two independently initialized PostgreSQL 16 engines")
    full = command(["lib/db/node_modules/.bin/drizzle-kit", "export", "--dialect",
                    "postgresql", "--schema", "./lib/db/src/schema/index.ts"]).stdout
    (RUN / "current-offline-schema.sql").write_text(full)
    diff = json.loads((ROOT / "docs/migrations/nabya-pilot-schema-diff.json").read_text())
    additions = {}
    for c in diff["columns"]["added"]:
        additions.setdefault(c["table_name"], set()).add(c["column_name"])
    new_tables = {"marketplace_bank_payout_evidence", "marketplace_conversions",
                  "marketplace_conversion_contexts"}
    constraints = {c["constraint_name"] for c in diff["constraints"]["added"]}
    indexes = {c["index_name"] for c in diff["indexes"]["added"]}
    baseline = []
    for statement in full.split(";\n"):
        statement = statement.strip()
        if not statement:
            continue
        m = re.match(r'CREATE TABLE "([^"]+)" \(\n([\s\S]*)\n\)', statement)
        if m:
            table, body = m.groups()
            if table in new_tables:
                continue
            lines = []
            for line in body.splitlines():
                line = line.strip()
                col = re.match(r'^"([^"]+)" ', line)
                con = re.match(r'^CONSTRAINT "([^"]+)"', line)
                if col and col[1] in additions.get(table, set()):
                    continue
                if con and con[1] in constraints:
                    continue
                lines.append(line.rstrip(","))
            statement = f'CREATE TABLE "{table}" (\n' + ",\n".join(lines) + "\n)"
        else:
            if any(f'"{t}"' in statement for t in new_tables):
                continue
            if any(f'"{i}"' in statement for i in indexes | constraints):
                continue
        baseline.append(statement + ";")
    (RUN / "synthetic-baseline.sql").write_text("\n".join(baseline))
    sql(srcsock, "\n".join(baseline))
    absent = sql(srcsock, """SELECT NOT EXISTS(SELECT 1 FROM information_schema.columns
      WHERE table_schema='public' AND table_name='marketplace_orders'
        AND column_name='pricing_snapshot');""").stdout.strip()
    if absent != "t":
        raise RuntimeError("Derived baseline still includes new pricing snapshot")
    passed("Offline derived full baseline DDL loaded (not certified production schema)")
    sql(srcsock, f"""CREATE TABLE public.nabya_rehearsal_guard (
      resource_id uuid PRIMARY KEY, dedicated_nonproduction boolean,
      no_sensitive_data boolean, outbound_financial_paths_blocked boolean,
      approved_until timestamptz);
      INSERT INTO public.nabya_rehearsal_guard VALUES
      ('{RESOURCE}',true,true,true,now()+interval '1 day');""")
    fixture(srcsock, "marketplace_driver_profiles", {
        "driver_id": "synthetic_driver", "contact_email": "synthetic@example.invalid",
        "contact_phone": "synthetic-not-a-phone", "services": '["ride","laundry"]'})
    fixture(srcsock, "marketplace_provider_accounts", {
        "clerk_user_id": "synthetic_owner", "provider_id": "synthetic_provider",
        "stripe_account_id": "synthetic_test_provider_not_a_stripe_object"})
    fixture(srcsock, "marketplace_driver_accounts", {
        "clerk_user_id": "synthetic_driver_owner", "driver_id": "synthetic_driver",
        "stripe_account_id": "synthetic_test_driver_not_a_stripe_object"})
    for id, state in (("synthetic_order_6", "completed"), ("synthetic_order_null", "pending")):
        fixture(srcsock, "marketplace_orders", {
            "id": id, "kind": "laundry", "customer_id": "synthetic_customer",
            "provider_id": "synthetic_provider", "items": "[]", "address": "Synthetic address only",
            "subtotal": "100.00", "delivery_fee": "10.00", "total": "112.20",
            "commission": "6.00", "provider_earnings": "94.00", "driver_earnings": "8.00",
            "status": state, "payment_status": "paid" if state == "completed" else "not_started",
            "driver_id": "synthetic_driver"})
    fixture(srcsock, "marketplace_rides", {
        "id": "synthetic_ride_6", "customer_id": "synthetic_customer",
        "pickup": "Synthetic pickup", "destination": "Synthetic destination",
        "fare": "100.00", "commission": "6.00", "driver_earnings": "94.00",
        "status": "completed", "driver_id": "synthetic_driver"})
    for id, state in (("synthetic_paid", "succeeded"), ("synthetic_failed", "failed")):
        fixture(srcsock, "marketplace_payment_attempts", {
            "id": id, "resource_type": "order", "resource_id": "synthetic_order_6",
            "customer_id": "synthetic_customer", "amount_cents": 11220,
            "idempotency_key": id + "_key", "status": state})
    fixture(srcsock, "marketplace_refunds", {
        "id": "synthetic_refund", "payment_id": "synthetic_paid", "resource_type": "order",
        "resource_id": "synthetic_order_6", "amount_cents": 2200,
        "idempotency_key": "synthetic_refund_key", "reason": "synthetic_rehearsal", "status": "succeeded"})
    fixture(srcsock, "marketplace_payout_recipients", {
        "id": "synthetic_recipient", "recipient_type": "provider",
        "recipient_id": "synthetic_provider", "owner_id": "synthetic_owner"})
    fixture(srcsock, "marketplace_payouts", {
        "id": "synthetic_payout", "payment_id": "synthetic_paid", "resource_type": "order",
        "resource_id": "synthetic_order_6", "recipient_type": "provider",
        "recipient_id": "synthetic_provider", "amount_cents": 9400,
        "idempotency_key": "synthetic_payout_key", "status": "pending"})
    fixture(srcsock, "marketplace_payment_reconciliations", {
        "id": "synthetic_reconciliation", "payment_id": "synthetic_paid"})
    fixture(srcsock, "marketplace_payment_disputes", {
        "id": "synthetic_dispute", "payment_id": "synthetic_paid", "resource_type": "order",
        "resource_id": "synthetic_order_6", "status": "open",
        "reason": "synthetic_only", "amount_cents": 11220})
    before = capture(srcsock)
    (RUN / "before.csv").write_text(before)
    premeta = metadata(srcsock)
    (RUN / "baseline-metadata.json").write_text(premeta)
    passed("Synthetic historical, ownership, refund and payout/reconciliation records loaded")
    physical = RUN / "physical-baseline"
    command(["pg_basebackup", "-h", srcsock, "-p", "55439", "-U", "runner",
             "-D", physical, "-Fp", "-X", "stream", "-c", "fast",
             "--manifest-checksums=SHA256", "--no-password"])
    command(["pg_verifybackup", physical])
    passed("Physical baseline backup and pg_verifybackup")
    ddl = (ROOT / "docs/migrations/nabya-pilot-additive-review-only.sql").read_text()
    def manifest(mode):
        return f"""CREATE TEMP TABLE nabya_historical_mode_verification (
          payment_id text PRIMARY KEY,verified_mode text,evidence_reference text);
          INSERT INTO nabya_historical_mode_verification
          SELECT id,'{mode}','synthetic-generator-no-real-Stripe-object'
          FROM marketplace_payment_attempts;\n"""
    for mode in ("missing", "unknown", "live"):
        p = sql(srcsock, guarded(("" if mode == "missing" else manifest(mode)) + ddl), False)
        if p.returncode == 0 or not re.search("manifest required|Unverified or LIVE", p.stdout):
            raise RuntimeError("Expected mode guard rejection: " + mode)
        if capture(srcsock) != before or metadata(srcsock) != premeta:
            raise RuntimeError("Failed guard mutated baseline")
        passed(mode + " evidence rejected without baseline mutation")
    sql(srcsock, guarded(manifest("test") + ddl))
    if capture(srcsock) != before:
        raise RuntimeError("Historical fingerprint changed")
    passed("Prepared additive migration committed; all baseline fingerprints preserved")
    postmeta = metadata(srcsock)
    (RUN / "migrated-metadata.json").write_text(postmeta)
    sql(srcsock, guarded(manifest("test") + ddl))
    if capture(srcsock) != before or metadata(srcsock) != postmeta:
        raise RuntimeError("Migration rerun changed schema/data")
    passed("Migration rerun idempotency")
    assert_sql(srcsock, "6% order/ride and NULL snapshot preservation", """
      (SELECT count(*) FROM marketplace_orders WHERE commission=6 AND pricing_snapshot IS NULL)=2
      AND (SELECT count(*) FROM marketplace_rides WHERE commission=6 AND pricing_snapshot IS NULL)=1""")
    assert_sql(srcsock, "Historical mode remains NULL and live capability defaults",
      """(SELECT count(*) FROM marketplace_payment_attempts WHERE stripe_mode IS NULL)=2
      AND NOT EXISTS(SELECT 1 FROM marketplace_provider_accounts WHERE stripe_live_account_id IS NOT NULL
        OR stripe_live_charges_enabled OR stripe_live_payouts_enabled)
      AND NOT EXISTS(SELECT 1 FROM marketplace_driver_accounts WHERE stripe_live_account_id IS NOT NULL
        OR stripe_live_charges_enabled OR stripe_live_payouts_enabled)""")
    # Database-level compatibility only; not API authorization or settlement E2E.
    assert_sql(srcsock, "Ownership/refund/payout reconciliation joins remain readable",
      """(SELECT count(*) FROM marketplace_orders o JOIN marketplace_provider_accounts a
        ON a.provider_id=o.provider_id WHERE a.clerk_user_id='synthetic_owner')=2
      AND (SELECT sum(amount_cents) FROM marketplace_refunds WHERE payment_id='synthetic_paid')=2200
      AND (SELECT sum(amount_cents) FROM marketplace_payouts WHERE payment_id='synthetic_paid')=9400""")
    holder_args = ["psql", "-X", "-q", "-w", "-h", str(srcsock), "-p", "55439",
                   "-U", "runner", "-d", DB, "-v", "ON_ERROR_STOP=1",
                   "-v", f"expected_database={DB}", "-v", f"resource_id={RESOURCE}",
                   "-f", "docs/rehearsal/lock-holder.sql"]
    with (RUN / "lock-holder.log").open("w") as f:
        holder = subprocess.Popen(holder_args, cwd=ROOT, env=SAFE_ENV, stdout=f, stderr=f)
        try:
            locked = False
            for _ in range(40):
                if sql(srcsock, """SELECT EXISTS(SELECT 1 FROM pg_locks
                  WHERE relation='marketplace_orders'::regclass AND mode='AccessExclusiveLock'
                  AND granted)::text;""").stdout.strip() == "true":
                    locked = True
                    break
                time.sleep(.1)
            if not locked:
                raise RuntimeError("Lock holder not observed")
            probe = sql(srcsock, "\\i docs/rehearsal/lock-probe.sql\n", False)
            if probe.returncode == 0 or "lock timeout" not in probe.stdout:
                raise RuntimeError("Expected bounded reader lock timeout")
            passed("Concurrent legacy-column reader fails bounded under exclusive DDL lock")
            migration_probe = sql(srcsock, guarded(manifest("test") + ddl), False)
            if migration_probe.returncode == 0 or "lock timeout" not in migration_probe.stdout:
                raise RuntimeError("Expected bounded migration lock timeout")
            passed("Concurrent migration fails bounded and rolls back under exclusive lock")
        finally:
            if holder.wait(timeout=20):
                raise RuntimeError("Lock holder failed")
    assert_sql(srcsock, "Legacy reader recovers after lock release",
               "(SELECT count(*) FROM marketplace_orders)=2")
    # PostgreSQL idempotency uniqueness probe, within a rolled-back synthetic transaction.
    p = sql(srcsock, """BEGIN;
      INSERT INTO marketplace_refunds SELECT * FROM marketplace_refunds;
      ROLLBACK;""", False)
    if p.returncode == 0 or "duplicate key" not in p.stdout:
        raise RuntimeError("Expected duplicate refund rejection")
    passed("Duplicate refund record rejected by database uniqueness")
    dump = RUN / "migrated.dump"
    command(["pg_dump", "-h", srcsock, "-p", "55439", "-U", "runner", "-d", DB,
             "-Fc", "-f", dump])
    command(["pg_restore", "-h", dstsock, "-p", "55439", "-U", "runner", "-d", DB,
             "--exit-on-error", dump])
    if capture(dstsock) != before or metadata(dstsock) != postmeta:
        raise RuntimeError("Logical restore integrity mismatch")
    passed("Logical migrated backup restored into independent engine; data/schema match")
    # Compare to offline current schema using a fresh empty DB on the isolated target.
    expected_db = "nabya_rehearsal_expected"
    command(["createdb", "-h", dstsock, "-p", "55439", "-U", "runner", expected_db])
    command(["psql", "-X", "-q", "-w", "-h", dstsock, "-p", "55439", "-U", "runner",
             "-d", expected_db, "-v", "ON_ERROR_STOP=1", "-f", RUN / "current-offline-schema.sql"])
    # Metadata query uses explicitly named DB; temporarily route only this helper.
    expected_sql = """SELECT table_name,column_name,udt_name,is_nullable,column_default
      FROM information_schema.columns WHERE table_schema='public'
      AND table_name LIKE 'marketplace_%' ORDER BY table_name,ordinal_position;"""
    path = RUN / "expected-columns.sql"
    path.write_text(expected_sql)
    expected = command(["psql", "-X", "-qAt", "-w", "-h", dstsock, "-p", "55439",
                        "-U", "runner", "-d", expected_db, "-f", path]).stdout
    actual = sql(srcsock, expected_sql).stdout
    # Added columns append to physical order; compare by table+column name.
    if sorted(expected.splitlines()) != sorted(actual.splitlines()):
        raise RuntimeError("Migrated columns differ from offline current schema")
    passed("All migrated column types/defaults/nullability match offline current schema")
    command(["pg_ctl", "-D", restore, "-m", "fast", "-w", "stop"])
    PROCESSES.remove(restore)
    physical_restore = RUN / "physical-restored"
    shutil.copytree(physical, physical_restore)
    # No recovery/archive/upstream configuration exists: fresh local initdb source only.
    start(physical_restore, dstsock)
    if capture(dstsock) != before or metadata(dstsock) != premeta:
        raise RuntimeError("Physical restore baseline mismatch")
    passed("Physical recovery started on separate target; baseline data/schema match")
    assert_sql(dstsock, "Physical rollback restores old schema without pricing_snapshot",
      """NOT EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='public'
        AND table_name='marketplace_orders' AND column_name='pricing_snapshot')""")
    (RUN / "backup-sha256.json").write_text(json.dumps({
        "logical": hashlib.sha256(dump.read_bytes()).hexdigest(),
        "physical_manifest": hashlib.sha256((physical / "backup_manifest").read_bytes()).hexdigest()
    }, indent=2))
    RESULTS.append({"check": "Previous deployable release startup", "result": "BLOCKED",
                    "reason": "No verified previous deployable bundle supplied; SQL probes are not release startup"})
    print("BLOCKED: previous deployable release startup (artifact absent)", flush=True)


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        RESULTS.append({"check": "Execution", "result": "FAIL", "reason": str(e)})
        print("FAIL:", e, flush=True)
        raise
    finally:
        for data in reversed(PROCESSES):
            p = command(["pg_ctl", "-D", data, "-m", "fast", "-w", "stop"], False)
            RESULTS.append({"check": "Stop isolated engine " + data.name,
                            "result": "PASS" if p.returncode == 0 else "FAIL"})
        if RUN.exists():
            (RUN / "results.json").write_text(json.dumps({
                "scope": "Authorized local synthetic only; NOT actual production evidence",
                "resource_id": RESOURCE, "results": RESULTS,
                "production_accessed": False, "financial_traffic_executed": False
            }, indent=2))
