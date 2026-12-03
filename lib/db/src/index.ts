import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema";
import { assertSafeTestDatabaseUrl } from "./test-database-guard";

const { Pool } = pg;

// Runs before any Pool exists, so a non-local target is never queried.
assertSafeTestDatabaseUrl(process.env.DATABASE_URL, process.env.NODE_ENV);

if (!process.env.DATABASE_URL) {
  throw new Error(
    "DATABASE_URL must be set. Did you forget to provision a database?",
  );
}

export const pool = new Pool({ connectionString: process.env.DATABASE_URL });
export const db = drizzle(pool, { schema });
// Financial-operation advisory locks may span a Stripe request. Keep their
// connections separate so queries made during that request cannot exhaust
// the same pool waiting on themselves.
export const financialLockPool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 2,
});

export async function withFinancialOrderLock<T>(orderId: string, operation: () => Promise<T>): Promise<T> {
  const connection = await financialLockPool.connect();
  try {
    await connection.query("BEGIN");
    await connection.query("select pg_advisory_xact_lock(hashtext($1))", [`order-courier:${orderId}`]);
    const result = await operation();
    await connection.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await connection.query("ROLLBACK");
    } catch {
      // A lost connection releases its session's advisory lock on the server.
    }
    throw error;
  } finally {
    connection.release();
  }
}

export * from "./schema";
