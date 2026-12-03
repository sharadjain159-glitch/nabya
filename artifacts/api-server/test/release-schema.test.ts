import assert from "node:assert/strict";
import { after, test } from "node:test";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { pgTable, text, integer, uniqueIndex, check } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { pool } from "@workspace/db";
import { inspectReleaseSchema, releaseSchemaRequirements } from "../src/lib/release-schema";

after(() => pool.end());

test("release schema inspection finds missing structures and drift without changing rows", async () => {
  const client = await pool.connect();
  const schema = `release_check_${randomUUID().replaceAll("-", "")}`;
  const probe = pgTable("marketplace_payment_attempts", {
    id: text("id").primaryKey(),
    amount: integer("amount").notNull(),
    stripeMode: text("stripe_mode"),
  }, t => [
    uniqueIndex("marketplace_payment_attempts_amount_idx").on(t.amount),
    check("marketplace_payment_attempts_amount_check", sql`${t.amount} >= 0`),
  ]);
  const requirements = releaseSchemaRequirements([probe]);
  try {
    await client.query("BEGIN");
    await client.query(`CREATE SCHEMA "${schema}"`);
    const missing = await inspectReleaseSchema(client, requirements, schema);
    assert.equal(missing.requiredStructuresPresent, false);
    assert.deepEqual(missing.issues, [{ kind: "missing_table", table: "marketplace_payment_attempts" }]);
    await client.query(`CREATE TABLE "${schema}".marketplace_payment_attempts (id text PRIMARY KEY, amount integer NOT NULL, stripe_mode text,
      CONSTRAINT marketplace_payment_attempts_amount_check CHECK(amount >= 0))`);
    await client.query(`CREATE UNIQUE INDEX marketplace_payment_attempts_amount_idx ON "${schema}".marketplace_payment_attempts(amount)`);
    await client.query(`INSERT INTO "${schema}".marketplace_payment_attempts VALUES ('private-row-sentinel', 125, NULL)`);
    await client.query("COMMIT");
    const snapshot = async () => (await client.query(`SELECT * FROM "${schema}".marketplace_payment_attempts`)).rows;
    const before = await snapshot();
    await client.query("BEGIN READ ONLY");
    const ready = await inspectReleaseSchema(client, requirements, schema);
    assert.equal(ready.requiredStructuresPresent, true, JSON.stringify(ready.issues));
    assert.equal(ready.releaseAuthorized, false);
    assert.doesNotMatch(JSON.stringify(ready), /private-row-sentinel/);
    assert.deepEqual(await snapshot(), before);
    await client.query("COMMIT");
    await client.query("BEGIN");
    await client.query(`DROP INDEX "${schema}".marketplace_payment_attempts_amount_idx`);
    await client.query(`CREATE INDEX marketplace_payment_attempts_amount_idx ON "${schema}".marketplace_payment_attempts(amount)`);
    await client.query(`ALTER TABLE "${schema}".marketplace_payment_attempts ALTER COLUMN amount TYPE numeric,
      ALTER COLUMN amount DROP NOT NULL, ALTER COLUMN stripe_mode SET DEFAULT 'test'`);
    const drift = await inspectReleaseSchema(client, requirements, schema);
    assert.equal(drift.requiredStructuresPresent, false);
    for (const kind of ["column_type", "column_nullability", "payment_mode_default", "index_uniqueness"]) {
      assert.ok(drift.issues.some(issue => issue.kind === kind), kind);
    }
    await client.query(`ALTER TABLE "${schema}".marketplace_payment_attempts DROP CONSTRAINT marketplace_payment_attempts_amount_check`);
    await client.query(`ALTER TABLE "${schema}".marketplace_payment_attempts DROP COLUMN amount`);
    const removed = await inspectReleaseSchema(client, requirements, schema);
    for (const kind of ["missing_column", "missing_index", "missing_constraint"]) {
      assert.ok(removed.issues.some(issue => issue.kind === kind), kind);
    }
  } finally {
    await client.query("ROLLBACK");
    await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    client.release();
  }
});

test("requirements include every exported marketplace table and critical release objects", () => {
  const requirements = releaseSchemaRequirements();
  assert.ok(requirements.length > 20);
  for (const name of ["marketplace_provider_coverage", "marketplace_support_cases", "marketplace_payment_attempts", "marketplace_completion_confirmations"]) {
    assert.ok(requirements.some(t => t.name === name), name);
  }
  const modes = requirements.find(t => t.name === "marketplace_payment_attempts")!.columns.find(c => c.name === "stripe_mode")!;
  assert.equal(modes.notNull, false);
});

test("current disposable schema satisfies requirements including truncated PostgreSQL object names", async () => {
  const report = await inspectReleaseSchema(pool);
  assert.equal(report.requiredStructuresPresent, true, JSON.stringify(report.issues));
});

test("prospective workflow migration matches source structures and preserves old payment rows", async () => {
  const client = await pool.connect();
  const schema = `workflow_${randomUUID().replaceAll("-", "")}`;
  const requirements = releaseSchemaRequirements().filter(t =>
    ["marketplace_checkout_allocations", "marketplace_stripe_provisions"].includes(t.name));
  try {
    await client.query(`CREATE SCHEMA "${schema}"`);
    await client.query(`CREATE TABLE "${schema}".marketplace_payment_attempts (id text PRIMARY KEY, stripe_mode text, amount_cents integer)`);
    await client.query(`INSERT INTO "${schema}".marketplace_payment_attempts VALUES ('historical-unclassified', NULL, 1234), ('historical-test', 'test', 5678)`);
    const snapshot = async () => (await client.query(`SELECT * FROM "${schema}".marketplace_payment_attempts ORDER BY id`)).rows;
    const before = await snapshot();
    assert.equal((await inspectReleaseSchema(client, requirements, schema)).requiredStructuresPresent, false);
    const ddl = readFileSync(new URL("../../../docs/migrations/live-workflow-records-review-only.sql", import.meta.url), "utf8");
    await client.query(ddl.replaceAll("public.", `"${schema}".`));
    const report = await inspectReleaseSchema(client, requirements, schema);
    assert.equal(report.requiredStructuresPresent, true, JSON.stringify(report.issues));
    assert.deepEqual(await snapshot(), before);
    await assert.rejects(client.query(`INSERT INTO "${schema}".marketplace_checkout_allocations
      (payment_id, stripe_mode, snapshot, snapshot_hash) VALUES ('missing-payment', 'live', '{}', repeat('a',64))`), /foreign key/);
  } finally {
    await client.query("ROLLBACK");
    await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    client.release();
  }
});
