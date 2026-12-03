import { randomBytes } from "node:crypto";
import { appendFile, chmod, writeFile } from "node:fs/promises";

const clerkApiBase = "https://api.clerk.com/v1";
const clerkSecretKey = process.env.CLERK_SECRET_KEY?.trim();
const roles = [
  {
    key: "CUSTOMER",
    role: "customer",
    firstName: "Nabya",
    lastName: "Customer",
  },
  {
    key: "PROVIDER",
    role: "provider",
    firstName: "Nabya",
    lastName: "Provider",
  },
  { key: "COURIER", role: "driver", firstName: "Nabya", lastName: "Courier" },
  { key: "ADMIN", role: "admin", firstName: "Nabya", lastName: "Admin" },
];

function fail(message) {
  throw new Error(`NABYA E2E setup refused: ${message}`);
}
function required(name) {
  const value = process.env[name]?.trim();
  if (!value) fail(`${name} is required.`);
  return value;
}

function assertSafeTarget() {
  const baseUrl = required("NABYA_E2E_BASE_URL");
  let parsed;
  try {
    parsed = new URL(baseUrl);
  } catch {
    fail("NABYA_E2E_BASE_URL must be a valid HTTP(S) URL.");
  }
  if (!["http:", "https:"].includes(parsed.protocol)) {
    fail("NABYA_E2E_BASE_URL must use HTTP or HTTPS.");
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
    fail(
      "NABYA_E2E_CONFIRM_DISPOSABLE_DATA=true is required before database reset.",
    );
  }
  const databaseUrl = required("NABYA_E2E_DATABASE_URL");
  let database;
  try {
    database = new URL(databaseUrl);
  } catch {
    fail("NABYA_E2E_DATABASE_URL must be a valid database URL.");
  }
  const databaseName = decodeURIComponent(database.pathname).toLowerCase();
  if (/(^|[/_-])(prod|production|live)([/_.-]|$)/.test(databaseName)) {
    fail("database names that look like production are never accepted.");
  }
}

async function clerkRequest(path, init = {}) {
  const response = await fetch(`${clerkApiBase}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${clerkSecretKey}`,
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
  });
  if (!response.ok) {
    const body = await response.text();
    throw new Error(
      `Clerk API ${init.method ?? "GET"} ${path} failed (${response.status}): ${body.slice(0, 500)}`,
    );
  }
  return response.status === 204 ? null : response.json();
}

function envLine(name, value) {
  return `${name}=${value}\n`;
}

async function writeEnvironment(values) {
  const content = [
    "# Generated for one disposable NABYA browser-test run. Do not commit.",
    ...Object.entries(values).map(([name, value]) => envLine(name, value)),
  ].join("");
  const envFile = process.env.NABYA_E2E_ENV_FILE;
  if (envFile) {
    await writeFile(envFile, content, { encoding: "utf8", mode: 0o600 });
  }
  const githubEnv = process.env.GITHUB_ENV;
  if (githubEnv) {
    await appendFile(githubEnv, content, { encoding: "utf8" });
  }
  if (envFile) return envFile;
  if (githubEnv) return githubEnv;
  fail(
    "NABYA_E2E_ENV_FILE or GITHUB_ENV is required so test credentials stay out of source control.",
  );
}

async function deleteUsers(userIds) {
  for (const userId of userIds.reverse()) {
    try {
      await clerkRequest(`/users/${encodeURIComponent(userId)}`, {
        method: "DELETE",
      });
    } catch (error) {
      console.error(
        `Unable to delete disposable Clerk user ${userId}: ${error.message}`,
      );
      throw error;
    }
  }
}

assertSafeTarget();
if (!clerkSecretKey) fail("CLERK_SECRET_KEY is required.");
if (!clerkSecretKey.startsWith("sk_test_")) {
  fail("only a Clerk test/development secret key may provision browser users.");
}
const emailDomain = (process.env.NABYA_E2E_EMAIL_DOMAIN || "example.com")
  .trim()
  .toLowerCase();
if (!/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(emailDomain)) {
  fail("NABYA_E2E_EMAIL_DOMAIN must be a hostname such as example.com.");
}
const runId = (process.env.NABYA_E2E_RUN_ID || `${Date.now()}-${process.pid}`)
  .toLowerCase()
  .replace(/[^a-z0-9-]/g, "-")
  .replace(/-+/g, "-")
  .slice(0, 48);
const password =
  process.env.NABYA_E2E_ACCOUNT_PASSWORD ||
  `${randomBytes(24).toString("base64url")}A9!`;
if (password.length < 12)
  fail("NABYA_E2E_ACCOUNT_PASSWORD must contain at least 12 characters.");

const createdUserIds = [];
const values = {
  NABYA_E2E_RUN_ID: runId,
  NABYA_E2E_CREATED_USER_IDS: "",
  NABYA_E2E_ACCOUNT_PASSWORD: password,
};

try {
  for (const account of roles) {
    const email = `nabya-e2e-${account.key.toLowerCase()}-${runId}@${emailDomain}`;
    const user = await clerkRequest("/users", {
      method: "POST",
      body: JSON.stringify({
        email_address: [email],
        password,
        first_name: account.firstName,
        last_name: account.lastName,
        public_metadata: { role: account.role },
        skip_password_checks: true,
        skip_password_warnings: true,
      }),
    });
    createdUserIds.push(user.id);
    values[`NABYA_E2E_${account.key}_EMAIL`] = email;
    values[`NABYA_E2E_${account.key}_USER_ID`] = user.id;
    values[`NABYA_E2E_${account.key}_PASSWORD`] = password;
  }
  values.NABYA_E2E_CREATED_USER_IDS = createdUserIds.join(",");
  const envFile = await writeEnvironment(values);
  await chmod(envFile, 0o600).catch(() => {});
  console.log(
    `Created ${createdUserIds.length} disposable Clerk users for run ${runId}.`,
  );
  console.log(`Test environment variables written to ${envFile}.`);
} catch (error) {
  await deleteUsers(createdUserIds).catch(() => {});
  throw error;
}
