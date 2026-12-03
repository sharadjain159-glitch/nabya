import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { after, before, test } from "node:test";
import { eq } from "drizzle-orm";
import app from "../src/app";
import { db, marketplaceRides, pool } from "@workspace/db";

const runId = randomUUID().replaceAll("-", "");
const rideId = `ride-status-${runId}`;
let server: Server;
let baseUrl = "";

before(async () => {
  await db.insert(marketplaceRides).values({
    id: rideId,
    customerId: `ride-status-${runId}-customer`,
    pickup: "A",
    destination: "B",
    distance: "5.00",
    duration: "10 min",
    fare: "20.00",
    commission: "2.80",
    driverEarnings: "17.20",
    status: "Driver Assigned",
    paymentStatus: "paid",
    paymentId: `attempt-${runId}`,
  });
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  baseUrl = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.delete(marketplaceRides).where(eq(marketplaceRides.id, rideId));
  await pool.end();
});

test("a status sent in any casing is stored in the canonical lower-case form", async () => {
  const res = await fetch(`${baseUrl}/api/rides/${rideId}/status`, {
    method: "PATCH",
    headers: {
      "content-type": "application/json",
      "x-test-user-id": `ride-status-${runId}-admin`,
      "x-test-role": "admin",
    },
    body: JSON.stringify({ status: "Trip Started" }),
  });
  assert.equal(res.status, 200);
  const [row] = await db.select().from(marketplaceRides).where(eq(marketplaceRides.id, rideId));
  assert.equal(row?.status, "trip started");
});
