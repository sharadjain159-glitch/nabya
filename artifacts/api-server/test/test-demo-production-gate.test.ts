import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { after, before, test } from "node:test";
import app from "../src/app";
import { pool } from "@workspace/db";

const runId = randomUUID().replaceAll("-", "");
let server: Server;
let baseUrl = "";

before(async () => {
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  baseUrl = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

async function approve(kind: "provider" | "driver", id: string) {
  const confirmation = kind === "provider" ? "APPROVE TEST/DEMO PROVIDER" : "APPROVE TEST/SANDBOX COURIER";
  const res = await fetch(`${baseUrl}/api/admin/test-demo/${kind}-profiles/${id}/approve`, {
    method: "PATCH",
    headers: {
      "content-type": "application/json",
      "x-test-user-id": `test-demo-gate-${runId}-admin`,
      "x-test-role": "admin",
    },
    body: JSON.stringify({ confirmation, reason: "production gate check" }),
  });
  return { status: res.status, error: ((await res.json()) as { error?: unknown }).error };
}

for (const kind of ["provider", "driver"] as const) {
  test(`${kind} TEST/DEMO approval is hidden (404) in production isolation, even for an admin`, async () => {
    const previous = process.env.MARKETPLACE_TEST_PRODUCTION_ISOLATION;
    process.env.MARKETPLACE_TEST_PRODUCTION_ISOLATION = "true";
    try {
      // A nonexistent id: the gate must fire before any lookup, so the answer
      // cannot reveal whether the profile exists.
      const result = await approve(kind, `missing-${runId}`);
      assert.equal(result.status, 404);
      // The gate's own body, not the later "profile not found" lookup miss.
      assert.equal(result.error, "Not found");
    } finally {
      if (previous === undefined) delete process.env.MARKETPLACE_TEST_PRODUCTION_ISOLATION;
      else process.env.MARKETPLACE_TEST_PRODUCTION_ISOLATION = previous;
    }
  });
}

test("provider TEST/DEMO route still reaches its own checks outside production", async () => {
  // Non-production: passes the gate and fails later on the missing profile (404 "Provider profile not found").
  const res = await fetch(`${baseUrl}/api/admin/test-demo/provider-profiles/missing-${runId}/approve`, {
    method: "PATCH",
    headers: {
      "content-type": "application/json",
      "x-test-user-id": `test-demo-gate-${runId}-admin`,
      "x-test-role": "admin",
    },
    body: JSON.stringify({ confirmation: "APPROVE TEST/DEMO PROVIDER", reason: "production gate check" }),
  });
  const body = (await res.json()) as { error?: unknown };
  assert.equal(res.status, 404);
  assert.equal(body.error, "Provider profile not found");
});
