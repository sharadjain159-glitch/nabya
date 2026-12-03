import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, writeFileSync, chmodSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

test("private launch material stays outside Git and Replit deployment snapshots", () => {
  for (const file of [".gitignore", ".replitignore"]) {
    const patterns = readFileSync(file, "utf8").split(/\r?\n/);
    assert.ok(patterns.includes("/docs/launch-readiness/"), file);
  }
  const patterns = readFileSync(".replitignore", "utf8").split(/\r?\n/);
  for (const path of [".git", "**/.env", "**/.env.*", "**/test-results", "**/playwright-report"]) {
    assert.ok(patterns.includes(path), path);
  }
});

test("Replit post-merge installs locked dependencies without mutating database schema", t => {
  const root = mkdtempSync(join(tmpdir(), "nabya-post-merge-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pnpm = join(root, "pnpm");
  const log = join(root, "calls");
  writeFileSync(pnpm, '#!/bin/sh\nprintf "%s\\n" "$*" >> "$CALL_LOG"\nexit "${INSTALL_EXIT:-0}"\n');
  chmodSync(pnpm, 0o700);
  for (const status of [0, 7]) {
    writeFileSync(log, "");
    const result = spawnSync("bash", ["scripts/post-merge.sh"], { encoding: "utf8",
      env: { PATH: `${root}:${process.env.PATH}`, CALL_LOG: log, INSTALL_EXIT: String(status) } });
    assert.equal(result.status, status);
    assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), ["install --frozen-lockfile"]);
  }
});
