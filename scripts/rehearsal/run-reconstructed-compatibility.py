#!/usr/bin/env python3
"""Startup/read probes of deployment-linked RECONSTRUCTED source only.

Uses copies/restores of existing synthetic backups, never DATABASE_URL from the
workspace. No migrations or real identity/payment services are exercised.
"""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import time
import urllib.request
import urllib.error
import uuid

ROOT = Path(__file__).resolve().parents[2]
BASE = ROOT / ".local/nabya-reconstructed-september"
WORK = BASE / ("compatibility-" + str(uuid.uuid4())[:8])
SOURCE = BASE / "source"
OLD = ROOT / ".local/nabya-synthetic-68b6b859"
DB = "nabya_rehearsal_synthetic"
COMMIT = "a5005856727bbd264fd633b7590172ea02765c84"
BUILD = "4824ef8f-319e-4828-b671-40e8ef3678ba"
SAFE = {"PATH": os.environ["PATH"], "HOME": str(BASE / "home"), "LANG": "C.UTF-8"}
SOCKET = Path("/tmp") / ("nabya-reconstructed-" + str(uuid.uuid4())[:8])
RESULTS = []
ENGINES = []
CHILDREN = []


def run(args, cwd=ROOT, check=True):
    p = subprocess.run([str(x) for x in args], cwd=cwd, env=SAFE,
                       text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    with (WORK / "compatibility.log").open("a") as f:
        f.write("$ " + " ".join(map(str, args)) + "\n" + p.stdout)
    if check and p.returncode:
        raise RuntimeError("Command failed; see compatibility.log: " + str(args[0]))
    return p


def record(name, ok, detail=None):
    result = {"check": name, "result": "PASS" if ok else "FAIL"}
    if detail is not None:
        result["detail"] = detail
    RESULTS.append(result)
    print(result["result"] + ": " + name, flush=True)
    return ok


def query(socket, text):
    p = WORK / ("probe-" + str(uuid.uuid4())[:8] + ".sql")
    p.write_text(text)
    return run(["psql", "-X", "-qAt", "-w", "-h", socket, "-p", "55440",
                "-U", "runner", "-d", DB, "-v", "ON_ERROR_STOP=1", "-f", p]).stdout.strip()


def request(path, user=None, role=None):
    # Archived router is mounted directly at /api, not /api/marketplace.
    path = path.replace("/api/marketplace/", "/api/")
    headers = {}
    if user:
        headers["x-test-user-id"] = user
    if role:
        headers["x-test-role"] = role
    req = urllib.request.Request("http://127.0.0.1:46120" + path, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=12) as r:
            status, body = r.status, r.read().decode()
    except urllib.error.HTTPError as e:
        status, body = e.code, e.read().decode()
    try:
        body = json.loads(body)
    except json.JSONDecodeError:
        body = body[:300]
    with (WORK / "http-probes.jsonl").open("a") as f:
        f.write(json.dumps({"path": path, "user": user, "role": role,
                           "status": status, "body": body}) + "\n")
    return status, body


def stop(p):
    if p.poll() is None:
        p.terminate()
        try:
            p.wait(timeout=12)
        except subprocess.TimeoutExpired:
            p.kill()
            p.wait()


def data_digest(socket):
    sql = """SELECT md5(string_agg(payload,'|' ORDER BY payload)) FROM (
      SELECT to_jsonb(r)::text payload FROM marketplace_orders r UNION ALL
      SELECT to_jsonb(r)::text FROM marketplace_rides r UNION ALL
      SELECT to_jsonb(r)::text FROM marketplace_payment_attempts r UNION ALL
      SELECT to_jsonb(r)::text FROM marketplace_refunds r UNION ALL
      SELECT to_jsonb(r)::text FROM marketplace_payouts r UNION ALL
      SELECT to_jsonb(r)::text FROM marketplace_payment_reconciliations r UNION ALL
      SELECT to_jsonb(r)::text FROM marketplace_provider_accounts r UNION ALL
      SELECT to_jsonb(r)::text FROM marketplace_driver_accounts r) s;"""
    return query(socket, sql)


def fixture_for_receipts(socket):
    # Reconcile only these copied SYNTHETIC records to the old app's receipt
    # statuses. No existing rehearsal or production records are changed.
    query(socket, """UPDATE marketplace_payment_attempts SET status='paid'
      WHERE id='synthetic_paid';
      UPDATE marketplace_orders SET payment_id='synthetic_paid'
      WHERE id='synthetic_order_6';""")


def probes(socket, label):
    fixture_for_receipts(socket)
    before = data_digest(socket)
    env = {**SAFE, "NODE_ENV": "test", "PORT": "46120",
           "DATABASE_URL": f"postgresql://runner@localhost/{DB}?host={socket}&port=55440",
           "CLERK_PUBLISHABLE_KEY": "pk_test_c3ludGhldGljLmV4YW1wbGUuaW52YWxpZCQ",
           "CLERK_SECRET_KEY": "sk_test_rehearsal_not_a_real_credential",
           "CLERK_TELEMETRY_DISABLED": "1",
           "NABYA_RECONSTRUCTED_SOCKET_ROOT": str(SOCKET)}
    guard = ROOT / "scripts/rehearsal/reconstructed-network-guard.mjs"
    with (WORK / (label + "-app.log")).open("w") as log:
        app = subprocess.Popen(["node", "--import", str(guard), "--enable-source-maps",
                    "artifacts/api-server/dist/index.mjs"], cwd=SOURCE, env=env,
                    stdout=log, stderr=log)
        CHILDREN.append(app)
        ready = False
        for _ in range(80):
            if app.poll() is not None:
                break
            try:
                status, body = request("/api/healthz")
                if status == 200:
                    ready = True
                    break
            except (OSError, urllib.error.URLError):
                pass
            time.sleep(.15)
        record(label + " reconstructed API startup/health", ready)
        if not ready:
            stop(app)
            return
        status, rows = request("/api/marketplace/orders", "synthetic_customer", "customer")
        owned = status == 200 and isinstance(rows, list) and len(rows) == 2
        record(label + " customer historical order read", owned, {"status": status})
        if owned:
            record(label + " customer response excludes private commission", all(
                "commission" not in r for r in rows))
        status, rows = request("/api/marketplace/orders", "synthetic_unrelated", "customer")
        record(label + " unrelated customer isolation", status == 200 and rows == [])
        status, rows = request("/api/marketplace/rides", "synthetic_customer", "customer")
        record(label + " historical ride read", status == 200 and isinstance(rows, list)
               and len(rows) == 1, {"status": status})
        status, rows = request("/api/marketplace/orders")
        record(label + " unauthenticated order rejection", status == 401)
        status, rows = request("/api/marketplace/orders?scope=provider",
                               "synthetic_owner", "provider")
        record(label + " persisted provider ownership", status == 200 and isinstance(rows, list)
               and len(rows) == 2, {"status": status})
        if status == 200 and isinstance(rows, list):
            record(label + " historical provider earnings read", all(
                float(r.get("providerEarnings", -1)) == 94 for r in rows))
        status, rows = request("/api/marketplace/orders?scope=provider",
                               "synthetic_unrelated", "provider")
        record(label + " unowned provider rejection", status == 403, {"status": status})
        status, rows = request("/api/marketplace/orders", "synthetic_admin", "admin")
        record(label + " admin historical order read", status == 200 and isinstance(rows, list)
               and len(rows) == 2, {"status": status})
        if status == 200 and isinstance(rows, list):
            record(label + " admin historical 6% commission read", all(
                float(r.get("commission", -1)) == 6 for r in rows))
        status, rides = request("/api/marketplace/rides", "synthetic_admin", "admin")
        record(label + " admin historical ride commission read",
               status == 200 and isinstance(rides, list) and len(rides) == 1
               and float(rides[0].get("commission", -1)) == 6)
        status, receipt = request("/api/marketplace/orders/synthetic_order_6/receipt",
                                  "synthetic_customer", "customer")
        record(label + " customer-bound payment/refund receipt read", status == 200,
               {"status": status})
        if status == 200:
            pricing = receipt.get("pricing", {})
            payment = receipt.get("payment", {})
            record(label + " historical refund/dispute values retained",
                   pricing.get("originalTotalPaid") == 112.2
                   and pricing.get("refundedAmount") == 22
                   and pricing.get("netPaid") == 90.2
                   and payment.get("disputedAmount") == 112.2)
        status, body = request("/api/marketplace/orders/synthetic_order_6/receipt",
                               "synthetic_unrelated", "customer")
        record(label + " unrelated customer receipt rejection",
               status in (403, 404) and isinstance(body, dict) and "error" in body)
        status, body = request("/api/marketplace/provider/account", "synthetic_owner", "provider")
        record(label + " provider account read", status == 200, {"status": status})
        status, body = request("/api/marketplace/driver/account", "synthetic_driver_owner", "driver")
        record(label + " driver account read", status == 200, {"status": status})
        status, body = request("/api/test/payments/reconciliation", "synthetic_admin", "admin")
        record(label + " reconciliation endpoint read", status == 200, {"status": status})
        record(label + " unchanged synthetic historical/financial/ownership rows",
               data_digest(socket) == before)
        record(label + " historical prices intact through startup",
               query(socket, """SELECT ((
               SELECT count(*) FROM marketplace_orders WHERE commission=6)=2 AND
               (SELECT count(*) FROM marketplace_rides WHERE commission=6)=1)::text;""") == "true")
        if label == "migrated":
            record(label + " NULL snapshots and TEST/live isolation",
                   query(socket, """SELECT (
                   (SELECT count(*) FROM marketplace_orders WHERE pricing_snapshot IS NULL)=2
                   AND (SELECT count(*) FROM marketplace_rides WHERE pricing_snapshot IS NULL)=1
                   AND NOT EXISTS(SELECT 1 FROM marketplace_payment_attempts WHERE stripe_mode<>'test')
                   AND NOT EXISTS(SELECT 1 FROM marketplace_provider_accounts WHERE stripe_live_account_id
                     IS NOT NULL OR stripe_live_charges_enabled OR stripe_live_payouts_enabled))::text;""") == "true")
        stop(app)


def main():
    os.umask(0o077)
    WORK.mkdir(mode=0o700)
    message = run(["git", "show", "-s", "--format=%B", COMMIT]).stdout
    if f"Replit-Commit-Deployment-Build-Id: {BUILD}" not in message:
        raise RuntimeError("Direct deployment linkage missing")
    tree = run(["git", "show", "-s", "--format=%T", COMMIT]).stdout.strip()
    record("Exact build ID linked by Deployment commit to source tree", True)
    paths = ["pnpm-lock.yaml", ".replit",
             "artifacts/api-server/.replit-artifact/artifact.toml",
             "artifacts/nabya/.replit-artifact/artifact.toml"]
    proofs = {}
    for path in paths:
        historical = subprocess.check_output(["git", "show", f"{COMMIT}:{path}"], cwd=ROOT, env=SAFE)
        current = (SOURCE / path).read_bytes()
        if current != historical:
            raise RuntimeError("Archived config/lockfile changed: " + path)
        proofs[path] = hashlib.sha256(current).hexdigest()
    record("Archived lockfile and build config unchanged", True)
    artifacts = []
    for base in (SOURCE / "artifacts/api-server/dist", SOURCE / "artifacts/nabya/dist/public"):
        for file in sorted(base.rglob("*")):
            if file.is_file():
                artifacts.append({"path": str(file.relative_to(SOURCE)),
                    "sha256": hashlib.sha256(file.read_bytes()).hexdigest()})
    (WORK / "reconstructed-provenance.json").write_text(json.dumps({
        "label": "RECONSTRUCTED, NOT ORIGINAL DEPLOYED BYTES", "build_id": BUILD,
        "commit": COMMIT, "source_tree": tree, "configuration_sha256": proofs,
        "artifacts": artifacts, "runtime_node": run(["node", "--version"]).stdout.strip(),
        "pnpm": run(["pnpm", "--version"]).stdout.strip(),
        "runtime_limits": "TEST identity harness; no real Clerk/Stripe keys; Node network guard, not OS namespace"
    }, indent=2))
    SOCKET.mkdir(mode=0o700)
    baseline_data, migrated_data = WORK / "baseline-engine", WORK / "migrated-engine"
    if baseline_data.exists() or migrated_data.exists():
        raise RuntimeError("Refusing to overwrite prior engine evidence")
    shutil.copytree(OLD / "physical-baseline", baseline_data)
    run(["initdb", "-D", migrated_data, "-U", "runner", "--auth-local=trust",
         "--auth-host=reject", "--no-instructions"])
    for label, data in (("baseline", baseline_data), ("migrated", migrated_data)):
        socket = SOCKET / label
        socket.mkdir(mode=0o700)
        run(["pg_ctl", "-D", data, "-l", WORK / (label + "-engine.log"), "-o",
             f"-c listen_addresses='' -c unix_socket_directories='{socket}' -p 55440", "-w", "start"])
        ENGINES.append(data)
        if label == "migrated":
            run(["createdb", "-h", socket, "-p", "55440", "-U", "runner", DB])
            run(["pg_restore", "-h", socket, "-p", "55440", "-U", "runner",
                 "-d", DB, "--exit-on-error", OLD / "migrated.dump"])
        record(label + " TCP-disabled isolated synthetic recovery ready",
               query(socket, "SELECT (current_setting('listen_addresses')='')::text;") == "true")
        probes(socket, label)
    # Explicit rollback restart: same old app reads restored pre-migration DB.
    probes(SOCKET / "baseline", "rollback")
    public = SOURCE / "artifacts/nabya/dist/public"
    with (WORK / "static-server.log").open("w") as log:
        web = subprocess.Popen(["python3", "-m", "http.server", "46121", "--bind",
                 "127.0.0.1", "--directory", str(public)], cwd=SOURCE, env=SAFE,
                 stdout=log, stderr=log)
        CHILDREN.append(web)
        time.sleep(.5)
        with urllib.request.urlopen("http://127.0.0.1:46121/", timeout=5) as r:
            html = r.read()
            record("Reconstructed historical frontend static startup", r.status == 200 and b'id="root"' in html)
        stop(web)


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        RESULTS.append({"check": "Harness execution", "result": "FAIL", "detail": str(e)})
        print("FAIL:", e, flush=True)
        raise
    finally:
        for p in CHILDREN:
            stop(p)
        for data in reversed(ENGINES):
            p = run(["pg_ctl", "-D", data, "-m", "fast", "-w", "stop"], check=False)
            record("Isolated engine shutdown " + data.name, p.returncode == 0)
        (WORK / "compatibility-results.json").write_text(json.dumps({
            "scope": "RECONSTRUCTED historical application, isolated synthetic data",
            "production_accessed": False, "financial_traffic_executed": False,
            "results": RESULTS
        }, indent=2))
