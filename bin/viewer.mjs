#!/usr/bin/env node
/**
 * ait-web viewer — static console + /api forwarder in front of ait-agent.
 *
 * Usage:
 *   AIT_AGENT_SECRET=<secret> node bin/viewer.mjs --agent-url http://127.0.0.1:<port>
 *                                                 [--port <n>] [--host <127.0.0.1|0.0.0.0>] [--no-open]
 *
 * Normally started by the ait-pi pi/launcher.mjs (pi `/ait-web start`), which
 * starts the agent first and passes its URL + secret. The server keeps no
 * data: every /api/* call is forwarded to the agent (server/api-contract.mjs).
 *
 * Startup checks the agent: GET /aap/v1/health must answer with protocol
 * aap/1 (otherwise exit with AGENT_PROTOCOL_MISMATCH / AGENT_UNAVAILABLE).
 *
 * Env: AIT_AGENT_URL (alternative to --agent-url), AIT_AGENT_SECRET (required,
 *      never via argv), AIT_WEB_TOKEN (fixed console token, else random),
 *      AIT_WEB_HOST (bind address, default 127.0.0.1), AIT_WEB_DEV_ORIGIN
 *      (vite dev server origin), AIT_WEB_STATE_DIR (workflow marks; default
 *      ~/.ait-web/workflow), AIT_PARENT_PID.
 *
 * Security: binds 127.0.0.1 by default; --host 0.0.0.0 listens on all
 * interfaces (use only on a trusted network / behind an HTTPS reverse proxy).
 * Every /api/* call needs the one-time token printed at startup, sent as the
 * x-ait-token header; Origin must be same-origin and Host must be this server
 * (or AIT_WEB_DEV_ORIGIN) unless in 0.0.0.0 mode; the agent URL must be loopback.
 */
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createAgentClient } from "../server/agent-client.mjs";
import { AGENT_PROTOCOL } from "../server/api-contract.mjs";
import { createRouter } from "../server/router.mjs";
import { createWorkflowOrchestrator, defaultStateFile } from "../server/workflow-orchestrator.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DIST_DIR = path.resolve(HERE, "..", "web", "dist");

function die(code, msg) {
  console.error(`[ait-web] ${code}: ${msg}`);
  process.exit(1);
}

// ── CLI args ───────────────────────────────────────────────────────────────

const args = process.argv.slice(2);
let port = 5173;
let portExplicit = false;
let openBrowser = true;
let agentUrl = process.env.AIT_AGENT_URL || null;
let bindHost = process.env.AIT_WEB_HOST || "127.0.0.1";

for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === "--port") {
    port = Number(args[++i]);
    portExplicit = true;
    if (!Number.isInteger(port) || port < 0 || port > 65535) die("BAD_ARGS", "--port must be an integer between 0 and 65535");
  } else if (a === "--host") {
    bindHost = String(args[++i]);
  } else if (a === "--no-open") {
    openBrowser = false;
  } else if (a === "--agent-url") {
    agentUrl = String(args[++i]);
  } else if (a === "--help" || a === "-h") {
    console.log("Usage: AIT_AGENT_SECRET=… node bin/viewer.mjs --agent-url http://127.0.0.1:<port> [--port <n>] [--host <127.0.0.1|0.0.0.0>] [--no-open]");
    process.exit(0);
  } else {
    die("BAD_ARGS", `unknown option ${a} (ait-web no longer spawns ait/agent itself — start it via the ait-pi pi/launcher.mjs)`);
  }
}

if (!agentUrl) die("BAD_ARGS", "--agent-url (or AIT_AGENT_URL) is required");
if (!["127.0.0.1", "0.0.0.0"].includes(bindHost)) die("BAD_ARGS", "--host must be 127.0.0.1 or 0.0.0.0");
const secret = process.env.AIT_AGENT_SECRET ?? "";
if (secret.length < 16) die("BAD_ARGS", "AIT_AGENT_SECRET must be set (≥16 chars)");
if (!fs.existsSync(DIST_DIR)) {
  console.warn("[ait-web] warning: web/dist not found — run `npm run install:all && npm run build`.");
}

let agent;
try {
  agent = createAgentClient({ url: agentUrl, secret });
} catch (err) {
  die("BAD_ARGS", err.message);
}

// ── agent handshake (retry briefly: the launcher may start us right after it) ──

let health = null;
let lastErr = null;
for (let attempt = 0; attempt < 10 && !health; attempt++) {
  try {
    const h = await agent.health();
    if (h.status !== 200) die("AGENT_UNAVAILABLE", `health HTTP ${h.status}: ${h.body?.code ?? ""} ${h.body?.error ?? ""}`);
    health = h.body;
  } catch (err) {
    lastErr = err;
    await new Promise((r) => setTimeout(r, 300));
  }
}
if (!health) die("AGENT_UNAVAILABLE", `cannot reach ait-agent at ${agent.target.origin}: ${lastErr?.message}`);
if (health.protocol !== AGENT_PROTOCOL) {
  die("AGENT_PROTOCOL_MISMATCH", `agent speaks ${health.protocol ?? "unknown"}, ait-web needs ${AGENT_PROTOCOL}`);
}

const ACCESS_TOKEN = process.env.AIT_WEB_TOKEN || crypto.randomBytes(16).toString("hex");
if (process.env.AIT_WEB_TOKEN && process.env.AIT_WEB_TOKEN.length < 16) {
  console.warn("[ait-web] warning: AIT_WEB_TOKEN is shorter than 16 chars — use a random token.");
}
const DEV_ORIGIN = process.env.AIT_WEB_DEV_ORIGIN || null;

// ── v3 workflow orchestrator（auto/manual 控制只在这里；agent 命令面不动）──

/** 把 agent-client 的 call/subscribeEvents 包成编排器的 transport 契约。 */
const workflowTransport = {
  async info(type, params = {}) {
    const { status, body } = await agent.call("POST", "/info", { type, params });
    if (status !== 200 || !body?.ok) throw new Error(body?.error ?? `info ${type} HTTP ${status}`);
    return body.data ?? body;
  },
  async openSession(task) {
    const { status, body } = await agent.call("POST", "/sessions", task ?? {});
    if (status !== 200 && status !== 201) throw new Error(body?.error ?? `openSession HTTP ${status}`);
    return body;
  },
  async deliver(sid, text) {
    const { status, body } = await agent.call("POST", `/sessions/${encodeURIComponent(sid)}/messages`, { text });
    if (status === 409) return { ok: false, code: body?.code ?? "TURN_IN_PROGRESS", error: body?.error };
    if (status !== 202) return { ok: false, code: body?.code ?? "DELIVER_FAILED", error: body?.error ?? `deliver HTTP ${status}` };
    return body;
  },
  subscribe: (sid) => agent.subscribeEvents(sid),
  async closeSession(sid) {
    await agent.call("POST", `/sessions/${encodeURIComponent(sid)}/close`, {}).catch(() => {});
  },
};

/** discard 快照：只读扫描版本工作区（不写 project-docs，仅内存快照）。 */
const readVersionFiles = health.projectRoot
  ? async (version) => {
      const fsp = await import("node:fs/promises");
      const pathMod = await import("node:path");
      const root = pathMod.join(health.projectRoot, "project-docs", "versions", String(version));
      const out = {};
      for (const layer of ["prd", "fsd", "tdd"]) {
        out[layer] = [];
        const dir = pathMod.join(root, layer);
        let names = [];
        try {
          names = await fsp.readdir(dir);
        } catch {
          continue; // 目录不存在 = 该层无版本侧文件
        }
        for (const name of names) {
          if (!name.endsWith(".md")) continue;
          const content = await fsp.readFile(pathMod.join(dir, name), "utf-8").catch(() => null);
          if (content !== null) out[layer].push({ stem: name.slice(0, -3), content });
        }
      }
      return out;
    }
  : null;
const workflow = createWorkflowOrchestrator(workflowTransport, {
  readVersionFiles,
  // 方案设计的「已接受 / 标记设计完成」是 ait-web 的派生状态：落在 ait-web 自己的状态
  // 文件（$AIT_WEB_STATE_DIR 或 ~/.ait-web/workflow/，按项目 + 版本），不写 project-docs
  stateFile: health.projectRoot ? defaultStateFile(health.projectRoot) : null,
  debug: agent.debug,
});

// ── Server ─────────────────────────────────────────────────────────────────

let router;
try {
  router = createRouter({ token: ACCESS_TOKEN, distDir: DIST_DIR, agent, devOrigin: DEV_ORIGIN, workflow, allowAnyHost: bindHost === "0.0.0.0" });
} catch (err) {
  die("BAD_ARGS", err.message);
}

const server = createServer((req, res) => {
  router.handle(req, res).catch((err) => {
    console.error("[ait-web] unhandled route error:", err);
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader("Content-Type", "application/json");
    }
    res.end(JSON.stringify({ ok: false, error: "internal error", code: "INTERNAL" }));
  });
});
server.requestTimeout = 0; // SSE turns; upstream budgets live in api-contract

function listen(attemptPort, attemptsLeft) {
  server.once("error", (err) => {
    if (err.code === "EADDRINUSE" && !portExplicit && attemptsLeft > 0) {
      listen(attemptPort + 1, attemptsLeft - 1);
    } else {
      die("BIND_FAILED", `could not bind ${bindHost}:${attemptPort} — ${err.message}`);
    }
  });
  server.listen(attemptPort, bindHost, () => {
    const address = server.address();
    const boundPort = typeof address === "object" && address ? address.port : attemptPort;
    const url = `http://127.0.0.1:${boundPort}/?token=${ACCESS_TOKEN}`;
    console.log(`\n  ait-web — project: ${health.projectRoot ?? health.project ?? "?"}`);
    console.log(`  🤖  Agent:       ${agent.target.origin} · adapter ${health.adapter?.id ?? "?"}${health.adapter?.ok ? "" : " (degraded)"}`);
    console.log(`  🔑  Console URL: ${url}`);
    if (bindHost === "0.0.0.0") {
      console.log("  ⚠  Bound to 0.0.0.0: all interfaces; replace 127.0.0.1 above with the server IP for remote access.");
      console.log("     HTTP is plaintext — restrict the network / firewall or put an HTTPS reverse proxy in front.");
    }
    if (DEV_ORIGIN) console.log(`  🛠  Dev URL:     ${DEV_ORIGIN.replace(/\/+$/, "")}/?token=${ACCESS_TOKEN}`);
    console.error(`[ait-web] debug trace ${agent.debug.enabled ? "on — entries are written to the agent's debug log" : "off (AIT_DEBUG_LOG=0)"}`);
    console.log("");
    if (openBrowser) {
      const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "start" : "xdg-open";
      spawn(opener, [url], { shell: process.platform === "win32", stdio: "ignore", detached: true }).unref();
    }
  });
}

listen(port, 10);

// ── shutdown: nothing to persist — stop accepting, drop connections, exit ──

let shuttingDown = false;
function shutdown(reason) {
  if (shuttingDown) process.exit(130);
  shuttingDown = true;
  console.error(`[ait-web] ${reason} — shutting down`);
  server.close();
  server.closeAllConnections?.();
  agent.close();
  process.exit(0);
}
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

const parentPid = Number(process.env.AIT_PARENT_PID);
if (Number.isInteger(parentPid) && parentPid > 1) {
  const watch = setInterval(() => {
    try {
      process.kill(parentPid, 0);
    } catch {
      clearInterval(watch);
      shutdown(`parent ${parentPid} gone`);
    }
  }, 5_000);
  watch.unref();
}
