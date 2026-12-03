import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const RELEASE_SOURCE_DIRECTORIES = ["artifacts/api-server/src", "artifacts/api-server/test", "artifacts/nabya/src",
  "lib/db/src", "lib/api-zod/src", "lib/api-client-react/src", "lib/shared"];
export const RELEASE_SOURCE_FILES = ["scripts/release/check-release.mjs", "scripts/release/source-manifest.mjs", "scripts/e2e/validate-live-paths.mjs",
  "package.json", "pnpm-lock.yaml", "tsconfig.base.json", ".github/workflows/nabya-ci.yml",
  "artifacts/api-server/package.json", "artifacts/api-server/build.mjs", "artifacts/nabya/package.json", "artifacts/nabya/vite.config.ts", "lib/db/package.json",
  "artifacts/api-server/.replit-artifact/artifact.toml", "artifacts/nabya/.replit-artifact/artifact.toml",
  "docs/migrations/live-workflow-records-review-only.sql"];

/** Fixed source roots only. Private launch records, credentials and Git metadata
 * are never scanned, copied or included in this release artifact. */
export function collectReleaseSources(root = process.cwd()) {
  const paths = [...RELEASE_SOURCE_FILES];
  const walk = path => {
    const absolute = resolve(root, path);
    if (lstatSync(absolute).isSymbolicLink()) throw new Error("Release source symlinks require review");
    for (const item of readdirSync(absolute, { withFileTypes: true })) {
      const child = `${path}/${item.name}`;
      if (item.isSymbolicLink()) throw new Error("Release source symlinks require review");
      if (item.isDirectory()) walk(child);
      else if (item.isFile() && /\.(?:[cm]?[jt]sx?|json|css|svg)$/.test(item.name)) paths.push(child);
    }
  };
  for (const directory of RELEASE_SOURCE_DIRECTORIES) walk(directory);
  return Object.fromEntries(paths.sort().map(path => {
    if (lstatSync(join(root, path)).isSymbolicLink()) throw new Error("Release source symlinks require review");
    return [path, createHash("sha256").update(readFileSync(join(root, path))).digest("hex")];
  }));
}

export function verifyReleaseManifest(root = process.cwd()) {
  try {
    const manifest = JSON.parse(readFileSync(join(root, "scripts/release/validated-source.json"), "utf8"));
    const current = collectReleaseSources(root);
    if (manifest.schemaVersion !== 1 || manifest.evidenceKind !== "isolated_test_and_synthetic_stripe" ||
        manifest.productionPaymentsVerified !== false || !Array.isArray(manifest.checks) ||
        !["api", "typecheck", "frontend", "live_financial_simulation", "production_build"].every(name => manifest.checks.includes(name)))
      return ["Release validation manifest is incomplete or misrepresents production evidence"];
    if (JSON.stringify(current) !== JSON.stringify(manifest.files)) {
      const validated = manifest.files ?? {};
      const differing = [...new Set([...Object.keys(validated), ...Object.keys(current)])].sort()
        .filter(path => validated[path] !== current[path])
        .map(path => !(path in current) ? `${path} (missing)` : !(path in validated) ? `${path} (new)` : path);
      const shown = differing.slice(0, 20).join(", ") + (differing.length > 20 ? `, +${differing.length - 20} more` : "");
      return [`Release sources changed after validation; rerun checks and review the source manifest. Differing: ${shown}`];
    }
    return [];
  } catch { return ["Release source validation manifest is missing or unreadable"]; }
}
