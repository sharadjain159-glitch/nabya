import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { assessCatalogDiff, sourceSafety, APPLICATION_RELEASE_VALIDATED } from "./check-release.mjs";
import { collectReleaseSources, verifyReleaseManifest, RELEASE_SOURCE_DIRECTORIES, RELEASE_SOURCE_FILES } from "./source-manifest.mjs";

const checkedFiles = [
  "lib/db/src/schema/marketplace-payments.ts",
  "artifacts/api-server/src/lib/stripe-connect.ts",
  "artifacts/api-server/src/lib/marketplace-payments.ts",
  "docs/migrations/nabya-pilot-additive-review-only.sql",
];
function fixture(t, reviewed = true) {
  const root = mkdtempSync(join(tmpdir(), "nabya-release-guard-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const path of [...RELEASE_SOURCE_DIRECTORIES, ...RELEASE_SOURCE_FILES]) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    cpSync(path, join(root, path), { recursive: true });
  }
  for (const file of [...checkedFiles, "scripts/release/check-release.mjs"]) {
    const destination = join(root, file);
    mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
    let source = readFileSync(file, "utf8");
    if (file.endsWith("check-release.mjs"))
      source = source.replace(/APPLICATION_RELEASE_VALIDATED = (true|false)/,
        `APPLICATION_RELEASE_VALIDATED = ${reviewed}`);
    writeFileSync(destination, source, { mode: 0o600 });
  }
  writeFileSync(join(root, "scripts/release/validated-source.json"), JSON.stringify({
    schemaVersion: 1, evidenceKind: "isolated_test_and_synthetic_stripe", productionPaymentsVerified: false,
    checks: ["api", "typecheck", "frontend", "live_financial_simulation", "production_build"], files: collectReleaseSources(root),
  }));
  return { root, run: (...args) => spawnSync(process.execPath,
    ["scripts/release/check-release.mjs", "--publish", ...args], {
      cwd: root, encoding: "utf8", env: { PATH: process.env.PATH,
        NABYA_RELEASE_APPROVED: "true", NABYA_LIVE_PAYMENTS_ENABLED: "true" },
    }) };
}

const column = { table: "marketplace_payment_attempts", column: "stripe_mode",
  type: "text", default: null, nullable: true };
const catalog = columns => ({ columns, constraints: [], indexes: [] });

test("nullable no-default mode addition is additive, but never release authorization", () => {
  const r = assessCatalogDiff(catalog([column]), catalog([]));
  assert.equal(r.safeAdditiveShape, true);
  assert.equal(r.exactPublishSQLVerified, false);
  assert.equal(r.releaseAuthorized, false);
});
test("TEST default and NOT NULL are independently refused", () => {
  for (const change of [{ default: "'test'::text" }, { nullable: false }]) {
    assert.equal(assessCatalogDiff(catalog([{ ...column, ...change }]), catalog([]))
      .safeAdditiveShape, false);
  }
});
test("drop/rename and legacy type changes require review", () => {
  const old = { ...column, table: "marketplace_orders", column: "total", type: "numeric" };
  assert.equal(assessCatalogDiff(catalog([]), catalog([old])).safeAdditiveShape, false);
  assert.equal(assessCatalogDiff(catalog([{ ...old, type: "integer" }]), catalog([old]))
    .safeAdditiveShape, false);
});
test("constraint/index removal cannot be called safe additive", () => {
  for (const kind of ["constraints", "indexes"]) {
    assert.equal(assessCatalogDiff(catalog([]), { ...catalog([]),
      [kind]: [{ table: "marketplace_orders", name: "historic_guard", definition: "guard" }] })
      .safeAdditiveShape, false);
  }
});
test("validated source retains nullable modes and explicit TEST history without claiming production migration approval", () => {
  assert.deepEqual(sourceSafety(), []);
  assert.equal(typeof APPLICATION_RELEASE_VALIDATED, "boolean");
  const r = spawnSync(process.execPath, ["scripts/release/check-release.mjs", "--publish"],
    { encoding: "utf8", env: { PATH: process.env.PATH } });
  assert.equal(r.status, APPLICATION_RELEASE_VALIDATED && verifyReleaseManifest().length === 0 ? 0 : 2);
  assert.match(JSON.parse(r.stdout).productionMigrationApproval, /Required in Replit/);
});
test("unreviewed fixture fails closed despite environment and extra CLI approval flags", t => {
  const r = fixture(t, false).run("--approve", "--approved");
  assert.equal(r.status, 2);
  assert.match(r.stdout, /PRODUCTION RELEASE BLOCKED/);
});
test("review approval cannot bypass any original source-safety checks", t => {
  const f = fixture(t);
  const mutations = [
    [checkedFiles[0], text => text.replace('stripeMode: text("stripe_mode"),',
      'stripeMode: text("stripe_mode").default("test"),'), "Mode schema"],
    [checkedFiles[1], text => text.replace("LIVE_FINANCIAL_PATHS_VALIDATED = true;",
      "LIVE_FINANCIAL_PATHS_VALIDATED = false;"), "LIVE financial"],
    [checkedFiles[2], text => text.replaceAll('stripeMode: "test"', 'stripeMode: "live"'), "New fake payment"],
    [checkedFiles[3], text => text + "\nUPDATE synthetic_fixture SET stripe_mode = 'test';", "destructive/reclassification"],
    [checkedFiles[3], text => text.replace('ADD COLUMN IF NOT EXISTS "stripe_mode" text;',
      'ADD COLUMN IF NOT EXISTS "stripe_mode" text DEFAULT \'test\';'), "DDL still infers"],
  ];
  for (const [file, mutate, message] of mutations) {
    const original = readFileSync(file, "utf8");
    assert.notEqual(mutate(original), original, "fixture mutation must actually apply");
    writeFileSync(join(f.root, file), mutate(original));
    const result = f.run();
    assert.equal(result.status, 2);
    assert.ok(JSON.parse(result.stdout).blockers.some(x => x.includes(message)));
    writeFileSync(join(f.root, file), original);
  }
});
test("both production commands guard before compilation and propagate failures", t => {
  const root = mkdtempSync(join(tmpdir(), "nabya-build-order-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, "bin"); mkdirSync(bin, { mode: 0o700 });
  // These are private fake executables, not approval overrides in real commands.
  writeFileSync(join(bin, "node"),
    '#!/bin/sh\nprintf "guard\\n" >> "$LOG_PATH"\nexit "$GUARD_EXIT"\n', { mode: 0o700 });
  writeFileSync(join(bin, "pnpm"),
    '#!/bin/sh\nprintf "compiler\\n" >> "$LOG_PATH"\nexit "$COMPILER_EXIT"\n', { mode: 0o700 });
  for (const service of ["api-server", "nabya"]) {
    const text = readFileSync(`artifacts/${service}/.replit-artifact/artifact.toml`, "utf8");
    const match = text.match(service === "api-server" ? /^args = (\[.*\])$/m : /^build = (\[.*\])$/m);
    assert.ok(match, "production command must be present");
    const args = JSON.parse(match[1]);
    assert.deepEqual(args.slice(0, 2), ["sh", "-c"]);
    assert.ok(args[2].startsWith("node scripts/release/check-release.mjs --publish && "));
    assert.ok(args[2].includes(`pnpm --filter @workspace/${service} run build`));
    assert.equal(args[2].includes("pnpm -r"), false);
    const log = join(root, "calls");
    for (const [guard, compiler, status, calls] of [
      [2, 0, 2, ["guard"]], [0, 3, 3, ["guard", "compiler"]], [0, 0, 0, ["guard", "compiler"]],
    ]) {
      writeFileSync(log, "");
      const result = spawnSync("sh", args.slice(1), { encoding: "utf8",
        env: { PATH: `${bin}:${process.env.PATH}`, LOG_PATH: log,
          GUARD_EXIT: String(guard), COMPILER_EXIT: String(compiler) } });
      assert.equal(result.status, status);
      assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), calls);
    }
  }
});


test("a valid code manifest permits compilation but never approves a target database", t => {
  const f = fixture(t);
  assert.equal(f.run().status, 0);
  writeFileSync(join(f.root, "artifacts/api-server/src/lib/checkout-allocation.ts"), "// changed after validation\n", { flag: "a" });
  const result = f.run();
  assert.equal(result.status, 2);
  assert.match(result.stdout, /sources changed after validation/);
});
