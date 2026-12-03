import { appendFile, readFile, unlink } from "node:fs/promises";

const clerkApiBase = "https://api.clerk.com/v1";

function readEnvFile(content) {
  return Object.fromEntries(
    content
      .split(/\r?\n/)
      .filter((line) => line && !line.startsWith("#"))
      .map((line) => {
        const separator = line.indexOf("=");
        return [line.slice(0, separator), line.slice(separator + 1)];
      }),
  );
}

async function clerkDelete(userId) {
  const response = await fetch(
    `${clerkApiBase}/users/${encodeURIComponent(userId)}`,
    {
      method: "DELETE",
      headers: { Authorization: `Bearer ${process.env.CLERK_SECRET_KEY}` },
    },
  );
  if (response.status !== 204 && response.status !== 404) {
    const body = await response.text();
    throw new Error(
      `Clerk API could not delete disposable user ${userId} (${response.status}): ${body.slice(0, 500)}`,
    );
  }
}

async function removeEnvironmentFile() {
  if (!process.env.NABYA_E2E_ENV_FILE) return;
  try {
    await unlink(process.env.NABYA_E2E_ENV_FILE);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

let fileValues = {};
if (process.env.NABYA_E2E_ENV_FILE) {
  try {
    fileValues = readEnvFile(
      await readFile(process.env.NABYA_E2E_ENV_FILE, "utf8"),
    );
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

const userIds = (
  fileValues.NABYA_E2E_CREATED_USER_IDS ||
  process.env.NABYA_E2E_CREATED_USER_IDS ||
  ""
)
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean);

if (!userIds.length) {
  console.log("No disposable NABYA Clerk users found; cleanup is complete.");
  await removeEnvironmentFile();
  process.exit(0);
}
if (!process.env.CLERK_SECRET_KEY) {
  throw new Error(
    "CLERK_SECRET_KEY is required to clean up disposable NABYA users.",
  );
}
if (!process.env.CLERK_SECRET_KEY.startsWith("sk_test_")) {
  throw new Error(
    "Only a Clerk test/development secret key may clean up browser users.",
  );
}

for (const userId of userIds.reverse()) {
  await clerkDelete(userId);
}

if (process.env.GITHUB_ENV) {
  await appendFile(
    process.env.GITHUB_ENV,
    "NABYA_E2E_CREATED_USER_IDS=\n",
    "utf8",
  );
}
console.log(`Deleted ${userIds.length} disposable Clerk users.`);
await removeEnvironmentFile();
