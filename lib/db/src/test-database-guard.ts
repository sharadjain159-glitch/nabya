const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

function refuse(reason: string): never {
  // Never echo the URL: it carries credentials.
  throw new Error(
    `NABYA test database guard: refusing to run tests against a non-local database (${reason}). ` +
      "Point DATABASE_URL at a disposable local Postgres (localhost, 127.0.0.1, ::1 or a unix socket).",
  );
}

function isLocalHost(host: string): boolean {
  // Empty host and absolute paths mean a unix-domain socket.
  return host === "" || host.startsWith("/") || LOOPBACK_HOSTS.has(host.toLowerCase());
}

/**
 * Under NODE_ENV=test, aborts unless DATABASE_URL targets this machine.
 * Several suites delete rows without a WHERE clause, so a remote target must
 * be rejected before the first query. A no-op in every other environment.
 */
export function assertSafeTestDatabaseUrl(
  databaseUrl: string | undefined,
  nodeEnv: string | undefined,
): void {
  if (nodeEnv !== "test") return;
  if (!databaseUrl) refuse("DATABASE_URL is not set");

  let parsed: URL;
  try {
    parsed = new URL(databaseUrl);
  } catch {
    refuse("DATABASE_URL is not a valid URL");
  }

  // node-postgres lets `?host=` / `?hostaddr=` override the URL authority, so
  // every effective host must be local, not just the one in the authority.
  const effectiveHosts = [
    parsed.hostname,
    parsed.searchParams.get("host"),
    parsed.searchParams.get("hostaddr"),
  ].filter((host): host is string => host !== null);

  if (!effectiveHosts.every(isLocalHost)) {
    refuse("host is not loopback or a unix socket");
  }
}
