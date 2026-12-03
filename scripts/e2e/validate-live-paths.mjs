import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const url = new URL(process.env.DATABASE_URL ?? "invalid:");
if (process.env.NODE_ENV !== "test" || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
    url.search || !/test/i.test(url.pathname)) throw new Error("Disposable loopback TEST database required");
const fixture = await mkdtemp(join(tmpdir(), "nabya-live-validation-"));
try {
  const api = join(fixture, "artifacts/api-server");
  await mkdir(api, { recursive: true });
  await cp(join(root, "artifacts/api-server/src"), join(api, "src"), { recursive: true });
  await mkdir(join(api, "test"));
  await cp(join(root, "artifacts/api-server/test/live-financial-paths.integration.ts"), join(api, "test/live-financial-paths.integration.ts"));
  await cp(join(root, "artifacts/api-server/package.json"), join(api, "package.json"));
  await cp(join(root, "tsconfig.base.json"), join(fixture, "tsconfig.base.json"));
  await symlink(join(root, "artifacts/api-server/node_modules"), join(api, "node_modules"));
  const entry = join(api, "src/lib/stripe-connect.ts");
  const source = await readFile(entry, "utf8");
  if (!/const LIVE_FINANCIAL_PATHS_VALIDATED = (?:false|true);/.test(source)) throw new Error("Source gate format changed; review validation fixture");
  // Only the isolated temporary source copy changes. There is no production
  // environment override or test endpoint that can unlock the working tree.
  await writeFile(entry, source.replace("const LIVE_FINANCIAL_PATHS_VALIDATED = false;", "const LIVE_FINANCIAL_PATHS_VALIDATED = true;"));
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("STRIPE_") || key.startsWith("NABYA_LIVE_")) delete env[key];
  const result = spawnSync(join(root, "scripts/node_modules/.bin/tsx"), ["--test", join(api, "test/live-financial-paths.integration.ts")],
    { cwd: root, env, stdio: "inherit" });
  process.exitCode = result.status ?? 1;
} finally { await rm(fixture, { recursive: true, force: true }); }
