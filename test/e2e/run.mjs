/**
 * CI entry point for the cross-repo E2E plan.
 *
 *   node test/e2e/run.mjs            # E2E suites only
 *   node test/e2e/run.mjs --all      # four repo suites + E2E, serial
 *
 * Serial on purpose: viewer ports and the core gateway's process.chdir are
 * process-global, and ait-core's test suite is the long pole (~3 min).
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { REPOS, ROOT, realTmpDir } from "./harness/paths.mjs";

const all = process.argv.includes("--all");
const env = { ...process.env, TMPDIR: realTmpDir() };

// Existing per-repo suites use mkdtemp and do not always clean up. Our own
// harness uses the ait-e2e-stack- prefix and must never leave one behind.
const TMP_PREFIXES = [
  "ait-e2e-stack-", "ait-e2e-proj-", "ait-e2e-audit-",
  "ait-agent-proj-", "ait-agent-audit-", "ait-gw-node-", "ait-pi-contract-",
];

function cleanupTemp() {
  const tmp = realTmpDir();
  const leaks = [];
  let removed = 0;
  for (const name of fs.readdirSync(tmp)) {
    if (!TMP_PREFIXES.some((p) => name.startsWith(p))) continue;
    if (name.startsWith("ait-e2e-stack-")) leaks.push(name);
    fs.rmSync(path.join(tmp, name), { recursive: true, force: true });
    removed += 1;
  }
  return { removed, leaks };
}

// Pre-existing platform failures in ait-core (macOS APFS case-insensitivity,
// Node 26 wrapper/fs behaviour). Explicit xfail list: anything NEW fails CI.
const KNOWN_CORE_FAILURES = [
  "--refresh-wrapper：只重写本平台 wrapper",
  "preserves spaces, Unicode, and the actual filesystem case",
  "validates actual memory source before replacing a valid delivery",
];

function run(label, cwd, args) {
  const t0 = Date.now();
  const r = spawnSync("npm", args, {
    cwd,
    env,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    timeout: 900_000,
  });
  return {
    label,
    status: r.status,
    out: `${r.stdout ?? ""}\n${r.stderr ?? ""}`,
    ms: Date.now() - t0,
  };
}

function tail(text, n = 30) {
  return text.trim().split("\n").slice(-n).join("\n");
}

const results = [];
let failed = false;

function record(label, ok, detail) {
  results.push({ label, ok, detail });
  if (!ok) failed = true;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
}

if (all) {
  const core = run("ait-core", REPOS.core, ["test"]);
  const failures = [...core.out.matchAll(/^\s*FAIL\s+(tests\/\S+) > (.+)$/gm)].map((m) => m[2].trim());
  const allKnown = failures.length === KNOWN_CORE_FAILURES.length
    && failures.every((f) => KNOWN_CORE_FAILURES.some((k) => f.includes(k)));
  record("ait-core", allKnown, `${core.ms}ms, ${failures.length} known platform xfails`);
  if (!allKnown) console.log(tail(core.out, 40));

  for (const [label, repo] of [["ait-agent", REPOS.agent], ["ait-pi", REPOS.pi], ["ait-web", REPOS.web]]) {
    const r = run(label, repo, ["test"]);
    record(label, r.status === 0, `${r.ms}ms`);
    if (r.status !== 0) console.log(tail(r.out, 40));
  }
}

const e2e = run("cross-repo E2E (L1-L4)", path.join(ROOT, "ait-web"), ["run", "test:e2e"]);
record("cross-repo E2E (L1-L4)", e2e.status === 0, `${e2e.ms}ms`);
if (e2e.status !== 0) console.log(tail(e2e.out, 80));

const { removed, leaks } = cleanupTemp();
record("temp workspace cleanup", leaks.length === 0, `${removed} stale temp dirs removed, ${leaks.length} harness leaks`);

console.log(`\n${results.filter((r) => r.ok).length}/${results.length} steps passed`);
process.exit(failed ? 1 : 0);
