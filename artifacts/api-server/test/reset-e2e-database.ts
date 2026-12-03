export {};

function fail(message: string): never {
  throw new Error(`NABYA E2E database reset refused: ${message}`);
}

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) fail(`${name} is required.`);
  return value;
}

function assertSafeTarget() {
  const baseUrl = required("NABYA_E2E_BASE_URL");
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    fail("NABYA_E2E_BASE_URL must be a valid HTTP(S) URL.");
  }
  const isLoopback = ["localhost", "127.0.0.1", "::1"].includes(
    parsed.hostname,
  );
  const isPublishedHost =
    parsed.hostname.endsWith(".replit.app") ||
    parsed.hostname.endsWith(".repl.co") ||
    parsed.hostname.endsWith(".replit.com");
  if (isPublishedHost || process.env.NABYA_E2E_ENV === "production") {
    fail("published and production targets are never accepted.");
  }
  if (!isLoopback && process.env.NABYA_E2E_ENV !== "staging") {
    fail("remote targets must set NABYA_E2E_ENV=staging.");
  }
  if (process.env.NABYA_E2E_MUTATIONS !== "isolated") {
    fail("NABYA_E2E_MUTATIONS=isolated is required.");
  }
  if (process.env.NABYA_E2E_ISOLATED_DATA !== "true") {
    fail("NABYA_E2E_ISOLATED_DATA=true is required.");
  }
  if (process.env.NABYA_E2E_CONFIRM_DISPOSABLE_DATA !== "true") {
    fail("NABYA_E2E_CONFIRM_DISPOSABLE_DATA=true is required.");
  }

  const disposableUrl = required("NABYA_E2E_DATABASE_URL");
  if (process.env.DATABASE_URL !== disposableUrl) {
    fail("DATABASE_URL must exactly match NABYA_E2E_DATABASE_URL.");
  }
  let database: URL;
  try {
    database = new URL(disposableUrl);
  } catch {
    fail("NABYA_E2E_DATABASE_URL must be a valid database URL.");
  }
  const databaseName = decodeURIComponent(database.pathname).toLowerCase();
  if (/(^|[/_-])(prod|production|live)([/_.-]|$)/.test(databaseName)) {
    fail("database names that look like production are never accepted.");
  }
}

assertSafeTarget();
required("NABYA_E2E_CUSTOMER_USER_ID");
const providerUserId = required("NABYA_E2E_PROVIDER_USER_ID");
const courierUserId = required("NABYA_E2E_COURIER_USER_ID");
const runId = required("NABYA_E2E_RUN_ID")
  .toLowerCase()
  .replace(/[^a-z0-9-]/g, "-")
  .replace(/-+/g, "-")
  .replace(/^-|-$/g, "")
  .slice(0, 48);
if (!runId) fail("NABYA_E2E_RUN_ID must contain letters or numbers.");
const providerId = `e2e-provider-${runId}`;
const driverId = `e2e-courier-${runId}`;

const {
  db,
  pool,
  marketplaceDriverAccounts,
  marketplaceDriverProfiles,
  marketplaceDeliveryEngagements,
  marketplaceOrders,
  marketplaceProviderAccounts,
  marketplaceProviderProfiles,
} = await import("@workspace/db");

try {
  await db.transaction(async (tx) => {
    // Fixtures are run-scoped; a shared development database must never be
    // cleared or have its settings changed by browser-test setup.
    await tx.insert(marketplaceProviderProfiles).values({
      providerId,
      name: `NABYA E2E Food ${runId}`,
      kind: "food",
      serviceArea: "E2E test area",
      contactEmail: `provider-${runId}@e2e.invalid`,
      contactPhone: "0400000000",
      isOpen: true,
      services: ["E2E food"],
      offerings: [{
        name: "E2E meal",
        description: "Isolated browser-test offering",
        category: "E2E",
        price: 12,
      }],
      status: "active",
    }).onConflictDoNothing();
    await tx.insert(marketplaceDriverProfiles).values({
      driverId,
      name: `NABYA E2E Courier ${runId}`,
      serviceArea: "E2E test area",
      contactEmail: `courier-${runId}@e2e.invalid`,
      contactPhone: "0400000001",
      vehicle: "E2E vehicle",
      registration: `E2E-${runId}`.slice(0, 64),
      services: ["food", "rides"],
      available: true,
      transportRequirementsAcknowledged: true,
      status: "active",
    }).onConflictDoNothing();
    await tx.insert(marketplaceProviderAccounts).values({
      clerkUserId: providerUserId,
      providerId,
      status: "active",
    }).onConflictDoNothing();
    await tx.insert(marketplaceDriverAccounts).values({
      clerkUserId: courierUserId,
      driverId,
      status: "active",
    }).onConflictDoNothing();
  });
} catch (error) {
  console.error(error);
  throw new Error("Could not reset the disposable NABYA database.");
} finally {
  await pool.end();
}

console.log(
  `Created isolated NABYA fixtures for provider ${providerId} and courier ${driverId}.`,
);
