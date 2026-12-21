/** Real ait-core project fixture: init via the CLI (no baseline specs, no acceptance plan). */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { CORE_BIN, CORE_DIST } from "./paths.mjs";

export function assertCoreBuilt() {
  assert.ok(fs.existsSync(CORE_DIST), `ait-core dist missing — run npm --prefix ${path.dirname(path.dirname(CORE_DIST))} run build`);
  assert.ok(fs.existsSync(CORE_BIN), "ait-core CLI bin missing");
}

/** Run `ait <args>` in projectRoot; CLI stdout is one JSON envelope. */
export function coreCli(projectRoot, args, env) {
  const r = spawnSync(process.execPath, [CORE_BIN, ...args], {
    cwd: projectRoot,
    env,
    encoding: "utf8",
    timeout: 120_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  assert.equal(r.status, 0, `ait ${args.join(" ")} failed (status ${r.status}):\n${r.stdout}\n${r.stderr}`);
  const text = r.stdout.trim();
  return text.startsWith("{") ? JSON.parse(text) : text;
}

/**
 * Initialize a real project-docs git repo. The acceptance command is NOT
 * configured here: ait-core registers acceptance as a plan covering every
 * required run of the current TEST graph, which only exists once specs are
 * written — `/ait acceptance set` does that during the workflow.
 */
export function initCoreProject(projectRoot, env) {
  assertCoreBuilt();
  fs.mkdirSync(projectRoot, { recursive: true });

  // the project root is the host (code) repository, as in a real project: version confirm /
  // merge bind its commit as the version's code_result
  execFileSync("git", ["init", "-q"], { cwd: projectRoot });
  execFileSync("git", ["config", "user.email", "ait-e2e@example.invalid"], { cwd: projectRoot });
  execFileSync("git", ["config", "user.name", "ait-e2e"], { cwd: projectRoot });

  const init = coreCli(projectRoot, ["init", "--name", "e2e"], env);
  assert.equal(init.ok, true, `ait init failed: ${JSON.stringify(init)}`);
  assert.ok(fs.existsSync(path.join(projectRoot, "project-docs", ".meta")), "project-docs/.meta created");
  assert.ok(fs.existsSync(path.join(projectRoot, "project-docs", ".git")), "project-docs is its own git repo");


  return {
    root: projectRoot,
    docs: path.join(projectRoot, "project-docs"),
    cli: (args) => coreCli(projectRoot, args, env),
  };
}
