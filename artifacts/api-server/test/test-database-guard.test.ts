import { test } from "node:test";
import assert from "node:assert/strict";
import { assertSafeTestDatabaseUrl } from "@workspace/db/test-database-guard";

const refused = /refusing to run tests against a non-local database/;

test("test database guard accepts loopback and unix-socket targets under NODE_ENV=test", () => {
  for (const url of [
    "postgres://u:p@127.0.0.1:54329/nabya_test",
    "postgres://u:p@localhost:5432/nabya_test",
    "postgres://u:p@[::1]:5432/nabya_test",
    "postgres:///nabya_test?host=/var/run/postgresql",
  ]) {
    assert.doesNotThrow(() => assertSafeTestDatabaseUrl(url, "test"), url);
  }
});

test("test database guard refuses non-local targets under NODE_ENV=test", () => {
  for (const url of [
    "postgres://u:p@db.example.com:5432/nabya_test",
    "postgres://u:p@ep-cool-name.us-east-2.aws.neon.tech/neondb",
    "postgres://u:p@10.0.0.5:5432/nabya_test",
    "postgres://u:p@localhost.evil.example/nabya_test",
    "postgres://u:p@127.0.0.1.evil.example/nabya_test",
  ]) {
    assert.throws(() => assertSafeTestDatabaseUrl(url, "test"), refused, url);
  }
});

test("test database guard refuses unparseable or missing URLs under NODE_ENV=test", () => {
  assert.throws(() => assertSafeTestDatabaseUrl("not a url", "test"), refused);
  assert.throws(() => assertSafeTestDatabaseUrl(undefined, "test"), refused);
});

test("test database guard error never echoes credentials", () => {
  try {
    assertSafeTestDatabaseUrl("postgres://admin:hunter2@db.example.com/x", "test");
    assert.fail("expected the guard to throw");
  } catch (error) {
    assert.ok(error instanceof Error);
    assert.doesNotMatch(error.message, /hunter2|admin/);
  }
});

test("test database guard does nothing outside NODE_ENV=test", () => {
  assert.doesNotThrow(() =>
    assertSafeTestDatabaseUrl("postgres://u:p@db.example.com/prod", "production"),
  );
  assert.doesNotThrow(() =>
    assertSafeTestDatabaseUrl("postgres://u:p@db.example.com/dev", undefined),
  );
});
