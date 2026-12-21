/**
 * L0 harness: start the real four-repo stack (ait-pi shell / ait-agent /
 * ait-web viewer, and optionally the real ait-core) in isolated temp dirs.
 *
 * Guarantees:
 *  - no LLM credentials reach any child process;
 *  - the only model adapter is the deterministic fake, the scripted adapter,
 *    or the real pi adapter driven by a local mock SDK;
 *  - audit / session / project state lives under one temp workspace;
 *  - TMPDIR is realpath'd (macOS /var symlink breaks ait-core's corpus check);
 *  - every spawned process is reaped and the workspace removed.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { createClient } from "./api.mjs";
import { initCoreProject, assertCoreBuilt } from "./project.mjs";
import {
  AGENT_BIN,
  MOCK_PI_SDK,
  PI_AGENT_BIN,
  REPOS,
  SCRIPTED_ADAPTER_MODULE,
  VIEWER_BIN,
  WEB_DIST_INDEX,
  realTmpDir,
} from "./paths.mjs";

const CREDENTIAL_KEYS = [
  "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "AZURE_OPENAI_API_KEY", "GOOGLE_API_KEY",
  "GEMINI_API_KEY", "DEEPSEEK_API_KEY", "PI_API_KEY", "AIT_AGENT_MODEL",
  "AIT_AGENT_ADAPTER", "AIT_AGENT_CORE", "AIT_AGENT_ADAPTER_MODULES", "AIT_PI_SDK",
  "AIT_CORE_PATH", "AIT_PARENT_PID", "AIT_WEB_PORT",
];

const LLM_ENDPOINTS = /api\.anthropic\.com|api\.openai\.com|generativelanguage\.googleapis\.com|api\.deepseek\.com/i;

function assertWebDist() {
  assert.ok(fs.existsSync(WEB_DIST_INDEX), "web/dist missing — run npm --prefix ait-web run build");
  const html = fs.readFileSync(WEB_DIST_INDEX, "utf8");
  assert.ok(html.includes('id="root"') && !html.includes("前端构建产物缺失"), "web/dist is the placeholder page");
}

function readLine(proc, pick, label, timeoutMs = 25_000) {
  return new Promise((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(() => reject(new Error(`${label} did not become ready in ${timeoutMs}ms: ${buf}`)), timeoutMs);
    proc.stdout.on("data", (b) => {
      buf += b.toString();
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        let value = null;
        try {
          value = pick(line);
        } catch {
          // partial / unrelated startup line
        }
        if (value) {
          clearTimeout(timer);
          resolve(value);
          return;
        }
      }
    });
    proc.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`${label} exited before ready (code ${code}): ${buf}`));
    });
  });
}

function exitOf(proc) {
  if (proc.exitCode !== null) return Promise.resolve(proc.exitCode);
  return new Promise((resolve) => proc.once("exit", resolve));
}

/**
 * @param {object} opts
 * @param {"fake"|"scripted"|"pi"} [opts.adapter]
 * @param {"fake"|"node"} [opts.core]
 * @param {boolean} [opts.initCore] run ait-core CLI init + acceptance set
 * @param {boolean} [opts.requireWebDist]
 * @param {number} [opts.fakeDelayMs]
 * @param {Record<string,string>} [opts.extraEnv]
 */
export async function startStack(opts = {}) {
  const {
    adapter = "fake",
    core = "fake",
    initCore = false,
    requireWebDist = true,
    fakeDelayMs = 60,
    extraEnv = {},
  } = opts;

  assert.ok(["fake", "scripted", "pi"].includes(adapter), `unknown adapter ${adapter}`);
  assert.ok(["fake", "node"].includes(core), `unknown core ${core}`);
  if (core === "node" || initCore) assertCoreBuilt();
  if (requireWebDist) assertWebDist();

  const tmp = realTmpDir();
  const work = fs.mkdtempSync(path.join(tmp, "ait-e2e-stack-"));
  const projectRoot = path.join(work, "project");
  const auditDir = path.join(work, "audit");
  const sessionsDir = path.join(work, "sessions");
  const promptLog = path.join(work, "prompts.jsonl");
  for (const d of [projectRoot, auditDir, sessionsDir]) fs.mkdirSync(d, { recursive: true });

  const secret = crypto.randomBytes(16).toString("hex");
  const env = { ...process.env };
  for (const key of CREDENTIAL_KEYS) delete env[key];
  Object.assign(env, {
    TMPDIR: tmp,
    AIT_AGENT_SECRET: secret,
    AIT_AGENT_AUDIT_DIR: auditDir,
    AIT_AGENT_SESSIONS_DIR: sessionsDir,
    AIT_WEB_TOKEN: "",
    AIT_WEB_DEV_ORIGIN: "",
    AIT_CORE_PATH: REPOS.core,
    FAKE_ADAPTER_DELAY_MS: String(fakeDelayMs),
    // Any accidental outbound request dies immediately (defense in depth).
    HTTPS_PROXY: "http://127.0.0.1:9",
    HTTP_PROXY: "http://127.0.0.1:9",
    ALL_PROXY: "http://127.0.0.1:9",
    NO_PROXY: "",
    GIT_AUTHOR_NAME: "ait-e2e",
    GIT_AUTHOR_EMAIL: "ait-e2e@example.invalid",
    GIT_COMMITTER_NAME: "ait-e2e",
    GIT_COMMITTER_EMAIL: "ait-e2e@example.invalid",
  });

  let agentEntry = AGENT_BIN;
  if (adapter === "scripted") {
    env.AIT_AGENT_ADAPTER_MODULES = SCRIPTED_ADAPTER_MODULE;
    env.AIT_SCRIPTED_PROMPTS_FILE = promptLog;
  } else if (adapter === "pi") {
    // bin/ait-pi.mjs registers the pi adapter itself — do not register twice.
    agentEntry = PI_AGENT_BIN;
    env.AIT_PI_SDK = MOCK_PI_SDK;
    env.AIT_MOCK_PI_PROMPTS_FILE = promptLog;
  }
  if (adapter !== "fake") fs.writeFileSync(promptLog, "");
  Object.assign(env, extraEnv);

  let project = null;
  if (initCore) {
    project = initCoreProject(projectRoot, env);
  } else {
    fs.mkdirSync(path.join(projectRoot, "project-docs"), { recursive: true });
  }

  const agentStderr = { text: "" };
  const webStderr = { text: "" };
  const agent = spawn(process.execPath, [agentEntry, projectRoot, "--port", "0", "--adapter", adapter, "--core", core], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  agent.stderr.on("data", (b) => { agentStderr.text += b.toString(); });

  const ready = await readLine(agent, (line) => (line.startsWith("{") ? JSON.parse(line) : null), "ait-agent");
  assert.equal(ready.protocol, "aap/1", `unexpected protocol: ${ready.protocol}`);
  assert.equal(ready.adapter.id, adapter, `unexpected adapter: ${JSON.stringify(ready.adapter)}`);
  assert.equal(ready.core.id, core, `unexpected core gateway: ${JSON.stringify(ready.core)}`);

  const web = spawn(process.execPath, [VIEWER_BIN, "--agent-url", `http://127.0.0.1:${ready.port}`, "--port", "0", "--no-open"], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  web.stderr.on("data", (b) => { webStderr.text += b.toString(); });

  const m = await readLine(
    web,
    (line) => line.match(/Console URL: (http:\/\/127\.0\.0\.1:\d+)\/\?token=([0-9a-f]+)/),
    "ait-web viewer",
  );
  const base = m[1];
  const token = m[2];
  const client = createClient(base, token);

  const stack = {
    work,
    projectRoot,
    auditDir,
    sessionsDir,
    promptLog,
    env,
    ready,
    secret,
    token,
    base,
    url: `${base}/?token=${token}`,
    agent,
    web,
    client,
    project,
    agentStderr: () => agentStderr.text,
    webStderr: () => webStderr.text,
    path: (...parts) => path.join(work, ...parts),

    auditText() {
      return fs.readdirSync(auditDir)
        .map((f) => fs.readFileSync(path.join(auditDir, f), "utf8"))
        .join("\n");
    },

    /** Prove every model turn was serviced locally and no secret leaked. */
    assertNoLlmTraffic({ minPrompts = 0 } = {}) {
      assert.ok(!LLM_ENDPOINTS.test(agentStderr.text), "agent logged a real LLM endpoint");
      assert.ok(!LLM_ENDPOINTS.test(webStderr.text), "viewer logged a real LLM endpoint");
      for (const key of CREDENTIAL_KEYS) {
        if (["AIT_AGENT_ADAPTER_MODULES", "AIT_PI_SDK", "AIT_CORE_PATH"].includes(key)) continue;
        assert.equal(env[key], undefined, `${key} must not reach child processes`);
      }
      if (adapter === "pi") {
        assert.equal(env.AIT_PI_SDK, MOCK_PI_SDK, "pi adapter must use the local mock SDK");
      }
      if (adapter !== "fake") {
        assert.ok(fs.existsSync(promptLog), "no prompt log — a real LLM adapter may have been used");
        const lines = fs.readFileSync(promptLog, "utf8").trim().split("\n").filter(Boolean);
        assert.ok(lines.length >= minPrompts, `expected at least ${minPrompts} local model turn(s), got ${lines.length}`);
        for (const line of lines) {
          const { text } = JSON.parse(line);
          assert.ok(!LLM_ENDPOINTS.test(text), "prompt referenced an external LLM endpoint");
          assert.ok(!/tok-(prd|fsd|tdd)-/.test(text), "context_token leaked into a model prompt");
        }
      }
      const audit = stack.auditText();
      assert.ok(!audit.includes(secret) && !audit.includes(token), "secret or token leaked into the audit log");
    },

    async stop({ keepWork = false } = {}) {
      client.closeAll();
      const procs = [web, agent].filter((p) => p && p.exitCode === null);
      for (const p of procs) p.kill("SIGTERM");
      await Promise.race([
        Promise.all(procs.map(exitOf)),
        new Promise((r) => setTimeout(r, 6000)),
      ]);
      for (const p of procs) if (p.exitCode === null) p.kill("SIGKILL");
      if (!keepWork) fs.rmSync(work, { recursive: true, force: true });
    },
  };
  return stack;
}
