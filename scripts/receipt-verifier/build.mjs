import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
// Reuse installed, locked tooling. No package install or marketplace build.
const require = createRequire(join(root, "artifacts/api-server/package.json"));
const { build } = require("esbuild");
const out = await mkdtemp(join(tmpdir(), "nabya-independent-receipt-"));
const bundle = join(out, "server.cjs");
const result = await build({
  absWorkingDir: root, entryPoints: ["scripts/receipt-verifier/server.ts"],
  outfile: bundle, platform: "node", target: "node22", format: "cjs",
  alias: { express: require.resolve("express") },
  bundle: true, treeShaking: true, metafile: true, logLevel: "silent",
});
const inputs = Object.keys(result.metafile.inputs);
const firstParty = inputs.filter(path => !path.includes("node_modules/"));
const expected = [
  "scripts/receipt-verifier/server.ts",
  "artifacts/api-server/src/routes/stripe-live-receipt.ts",
  "artifacts/api-server/src/lib/stripe-verification.ts",
];
if (firstParty.some(path => !expected.includes(path)) || expected.some(path => !firstParty.includes(path)) ||
    inputs.some(path => /node_modules\/.*(?:http-proxy-middleware|micromatch|braces@|\/braces\/|\/pg\/|drizzle|stripe\/)/.test(path))) {
  throw new Error("Unexpected dependency in independent receipt verifier; not a release candidate");
}
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const sourceHashes = {};
for (const path of [...firstParty, "scripts/receipt-verifier/build.mjs", "pnpm-lock.yaml"]) {
  sourceHashes[path] = digest(await readFile(join(root, path)));
}
const evidence = {
  kind: "development-only-independent-receipt-package", builtAt: new Date().toISOString(),
  parentWorkspaceCommit: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
  note: "New files may be uncommitted at build time; sourceHashes, not parent commit alone, identify built inputs.",
  esbuildVersion: require("esbuild").version, target: "node22", bundleSha256: digest(await readFile(bundle)),
  sourceHashes, firstPartyInputs: firstParty, dependencyInputCount: inputs.length - firstParty.length,
  productionReleaseReviewed: false, financialExecution: false,
};
await writeFile(join(out, "build-evidence.json"), `${JSON.stringify(evidence, null, 2)}\n`, { mode: 0o600 });
console.log(JSON.stringify({ directory: out, bundle, evidence }));
