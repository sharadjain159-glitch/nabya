import assert from "node:assert/strict";
import { test } from "node:test";
import { pool } from "@workspace/db";
import { inspectAdminSchema } from "../src/lib/admin-schema";
import { apiErrorDetails } from "../src/middlewares/api-errors";

test("old admin schema reports the exact missing additive migrations and passes after repair", async () => {
  const client = await pool.connect();
  const schema = `admin_schema_${Date.now()}`;
  try {
    await client.query("BEGIN");
    await client.query(`CREATE SCHEMA "${schema}"`);
    await client.query(
      `CREATE TABLE "${schema}".marketplace_support_cases (id text primary key)`,
    );
    const before = await inspectAdminSchema(client, schema);
    assert.equal(before.ready, false);
    assert.deepEqual(before.missing.map((x) => x.id).sort(), [
      "provider-booking-areas",
      "support-refund-link",
    ]);
    await client.query(
      `CREATE TABLE "${schema}".marketplace_provider_coverage (id text primary key,provider_id text not null,coverage jsonb,updated_by text not null,created_at timestamptz not null default now())`,
    );
    await client.query(
      `ALTER TABLE "${schema}".marketplace_support_cases ADD COLUMN refund_payment_id text`,
    );
    assert.deepEqual(await inspectAdminSchema(client, schema), {
      ready: true,
      missing: [],
    });
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
});

test("database errors return safe JSON details without SQL, values or HTML", () => {
  const cause = Object.assign(
    new Error("relation private_customers does not exist"),
    { code: "42P01" },
  );
  const error = new Error(
    "Failed query: select secret FROM private_customers where email=private@example.com",
    { cause },
  );
  const missing = apiErrorDetails(error);
  assert.equal(missing.status, 503);
  assert.equal(missing.body.code, "database_schema_outdated");
  assert.doesNotMatch(
    JSON.stringify(missing),
    /select secret|private_customers|private@example|<html/,
  );
  const failure = apiErrorDetails(new Error("password=do-not-expose"));
  assert.equal(failure.status, 500);
  assert.doesNotMatch(JSON.stringify(failure), /do-not-expose/);
});
