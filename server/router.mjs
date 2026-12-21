/**
 * router.mjs — static web/dist serving + the /api/* forwarder.
 *
 * The ait-web server keeps NO data and runs NO business logic: every /api/*
 * call is gated (http-guard: Host / Origin / Sec-Fetch-Site / x-ait-token /
 * JSON content type) and then forwarded through the explicit route table
 * (api-contract.mjs) to ait-agent over AAP v1. Spec data, CLI commands,
 * write locks, confirmations, chat sessions and the audit log all live in
 * ait-agent.
 *
 * Static serving is jailed inside web/dist, never serves sourcemaps, and
 * sets CSP / nosniff / no-referrer / frame-deny.
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

import { DEBUG_LOG_PATH, resolveRoute, resolveLocalRoute, MAX_BODY_BYTES, TIMEOUTS } from "./api-contract.mjs";
import { checkApiRequest, parseDevOrigin } from "./http-guard.mjs";

/** messages POST 是浏览器侧唯一的命令写入口（v2.0 投递模型）。 */
const CHAT_MSG_RE = /^\/api\/chat\/sessions\/([\w-]{1,128})\/messages$/;

const CONTENT_TYPES = {
  ".css": "text/css",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".js": "text/javascript",
  ".json": "application/json",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".txt": "text/plain",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

// index.html pulls Google Fonts; everything else is same-origin
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  "img-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

function setSecurityHeaders(res) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Frame-Options", "DENY");
}

function sendJson(res, statusCode, payload) {
  res.statusCode = statusCode;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(payload));
}

// ── static dist serving (path-jailed, async) ───────────────────────────────

async function isFile(p) {
  try {
    return (await fsp.stat(p)).isFile();
  } catch {
    return false;
  }
}

async function serveStatic(res, distDir, pathname) {
  setSecurityHeaders(res);
  res.setHeader("Content-Security-Policy", CSP);
  let relative;
  try {
    relative = pathname === "/" ? "index.html" : decodeURIComponent(pathname).replace(/^\/+/, "");
  } catch {
    res.statusCode = 400;
    res.end("Bad request");
    return;
  }
  const absolute = path.resolve(distDir, relative);
  if (absolute !== distDir && !absolute.startsWith(distDir + path.sep)) {
    res.statusCode = 403;
    res.end("Forbidden");
    return;
  }
  if (path.extname(absolute).toLowerCase() === ".map") {
    res.statusCode = 404;
    res.end("Not found");
    return;
  }
  let target = absolute;
  if (!(await isFile(absolute))) {
    // SPA fallback: unknown non-asset paths get index.html
    const index = path.join(distDir, "index.html");
    if (path.extname(relative) || !(await isFile(index))) {
      res.statusCode = 404;
      res.end("Not found");
      return;
    }
    target = index;
  }
  const body = await fsp.readFile(target);
  res.setHeader("Content-Type", CONTENT_TYPES[path.extname(target).toLowerCase()] ?? "application/octet-stream");
  // hashed assets are immutable; the HTML entry must revalidate so a stale
  // index.html never pins the browser to an old JS bundle
  if (path.basename(target) === "index.html") res.setHeader("Cache-Control", "no-cache");
  res.end(body);
}

function serveMissingBuildPage(res) {
  setSecurityHeaders(res);
  res.setHeader("Content-Security-Policy", CSP);
  res.statusCode = 200;
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.end(
    `<!doctype html><meta charset="utf-8"><title>ait-web</title>
     <body style="background:#0a0a0a;color:#a39787;font:13px/1.7 system-ui;padding:48px">
     <h1 style="color:#d4a574;font-weight:400">ait-web</h1>
     <p>前端构建产物缺失（web/dist 不存在）。</p>
     <p>请先运行：<code style="color:#e8c49a">npm run install:all &amp;&amp; npm run build</code></p>
     <p>API 已就绪（需 x-ait-token 请求头）。</p>
     </body>`,
  );
}

// ── local workflow routes (v3): JSON body reader + orchestrator dispatch ───

async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY_BYTES) throw Object.assign(new Error("body too large"), { code: "BODY_TOO_LARGE" });
    chunks.push(c);
  }
  if (!size) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf-8"));
  } catch {
    throw Object.assign(new Error("body is not valid JSON"), { code: "BAD_JSON" });
  }
}

// ── router factory ─────────────────────────────────────────────────────────

/**
 * @param {{token: string, distDir: string|null, agent: ReturnType<import("./agent-client.mjs").createAgentClient>, devOrigin?: string|null,
 *          allowAnyHost?: boolean,
 *          workflow?: {status: () => Promise<object>, step: (b?: object) => Promise<object>, chunk: (b?: object) => Promise<object>,
 *                      setMode: (b?: object) => Promise<object>, confirmGate?: (b?: {text?: string}) => Promise<object>}}} opts
 * @returns {{handle: (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => Promise<void>, inflight: () => number}}
 */
export function createRouter({ token, distDir, agent, devOrigin, workflow, allowAnyHost = false }) {
  const devHosts = parseDevOrigin(devOrigin);
  let inflight = 0;
  const debug = agent.debug ?? null;

  /** `ctx` (optional) collects the debug-trace facts of this request; see `traced` below. */
  async function handle(req, res, ctx) {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = url.pathname;

    if (!pathname.startsWith("/api/")) {
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.statusCode = 405;
        res.end("Method not allowed");
        return;
      }
      if (distDir && fs.existsSync(distDir)) await serveStatic(res, distDir, pathname);
      else serveMissingBuildPage(res);
      return;
    }

    setSecurityHeaders(res);
    const gate = checkApiRequest(req, { token, devHosts, allowAnyHost });
    if (!gate.ok) {
      if (ctx) ctx.gate = { code: gate.code, error: gate.error };
      sendJson(res, gate.status, { ok: false, error: gate.error, code: gate.code });
      return;
    }

    // v3 本地编排路由：未配置 workflow（如旧启动方式）时表现为 404，封闭性不变
    const local = resolveLocalRoute(req.method ?? "GET", pathname);
    if (local) {
      if ("error" in local) {
        sendJson(res, 405, { ok: false, code: local.error, error: `method not allowed ${req.method} ${pathname}` });
        return;
      }
      if (!workflow || typeof workflow[local.route.handler] !== "function") {
        sendJson(res, 404, { ok: false, code: "NOT_FOUND", error: `unknown endpoint ${req.method} ${pathname}` });
        return;
      }
      inflight += 1;
      try {
        let body = {};
        if (req.method === "POST") {
          try {
            body = await readJsonBody(req);
          } catch (err) {
            sendJson(res, err.code === "BODY_TOO_LARGE" ? 413 : 400, { ok: false, code: err.code, error: err.message });
            return;
          }
        }
        if (ctx) ctx.body = body;
        const result = await workflow[local.route.handler](body);
        if (ctx) ctx.response = result;
        // 业务拒绝（WORKFLOW_GATE_BLOCKED 等约定的 ok:false）回 200 + ok:false，与 agent 侧
        // confirm_required / WRITE_BUSY 的透传口径一致；仅真异常才是 5xx。
        // 互斥例外（spec 4.2「持锁期间其它写请求返回 409」）：RUN_ACTIVE / AUTO_ACTIVE 回 409
        const conflict = result?.code === "RUN_ACTIVE" || result?.code === "AUTO_ACTIVE";
        sendJson(res, conflict ? 409 : 200, result);
      } catch (err) {
        if (ctx) ctx.error = { message: err.message };
        console.error(`[ait-web] workflow ${local.route.handler} failed:`, err.message);
        sendJson(res, 500, { ok: false, code: "INTERNAL", error: "workflow internal error" });
      } finally {
        inflight -= 1;
      }
      return;
    }

    const resolved = resolveRoute(req.method ?? "GET", pathname, url.searchParams);
    if ("error" in resolved) {
      const status = resolved.error === "METHOD_NOT_ALLOWED" ? 405 : 404;
      sendJson(res, status, { ok: false, code: resolved.error, error: `unknown endpoint ${req.method} ${pathname}` });
      return;
    }

    // v3 第 4/8 条服务端硬门禁（第九版本起 GUI 表单装配与手输 `/ait …` 同源，都走这条
    // messages POST 唯一写入口）：先过 workflow.confirmGate 差集校验（层 confirm 未清空
    // 差集 → 拒绝投递）。门禁异常时放行（fail-open），agent 相位机仍是第二道防线。其余路由保持原样流式转发。
    const chatMsg = CHAT_MSG_RE.exec(pathname);
    if (req.method === "POST" && chatMsg && typeof workflow?.confirmGate === "function") {
      inflight += 1;
      try {
        let body;
        try {
          body = await readJsonBody(req);
        } catch (err) {
          sendJson(res, err.code === "BODY_TOO_LARGE" ? 413 : 400, { ok: false, code: err.code, error: err.message });
          return;
        }
        let gate = null;
        try {
          gate = await workflow.confirmGate({ text: typeof body?.text === "string" ? body.text : "" });
        } catch (err) {
          console.error("[ait-web] confirm gate failed (fail-open):", err.message);
        }
        if (ctx) {
          ctx.body = body;
          ctx.confirmGate = gate?.ok === false ? { code: gate.code, error: gate.error } : null;
        }
        if (gate && gate.ok === false) {
          sendJson(res, 200, gate);
          return;
        }
        try {
          const up = await agent.call("POST", `/sessions/${encodeURIComponent(chatMsg[1])}/messages`, body, { timeoutMs: TIMEOUTS.write });
          sendJson(res, up.status, up.body);
        } catch (err) {
          console.error(`[ait-web] agent unavailable: ${err.message}`);
          sendJson(res, 502, { ok: false, code: "AGENT_UNAVAILABLE", error: `无法连接 ait-agent：${err.message}` });
        }
      } finally {
        inflight -= 1;
      }
      return;
    }

    inflight += 1;
    try {
      await agent.forward(req, res, { ...resolved, ctx });
    } finally {
      inflight -= 1;
    }
  }

  /**
   * debug trace wrapper: one entry per /api request — what the page sent and what it
   * got back (gate decision, local answer or upstream status/body, aborts, errors).
   * The entry is handed to the agent, which owns the log file (agent-client.mjs).
   */
  async function traced(req, res) {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (!debug?.enabled || !url.pathname.startsWith("/api/") || url.pathname === DEBUG_LOG_PATH) return handle(req, res);
    const ctx = { method: req.method, path: url.pathname + url.search, started: Date.now() };
    try {
      await handle(req, res, ctx);
    } catch (err) {
      ctx.error = { message: err.message };
      throw err;
    } finally {
      debug.log("request", {
        method: ctx.method,
        path: ctx.path,
        body: ctx.body,
        gate: ctx.gate ?? null,
        confirmGate: ctx.confirmGate ?? null,
        upstream: ctx.upstream ?? null,
        error: ctx.error ?? null,
        aborted: ctx.aborted ?? false,
        status: res.statusCode,
        response: ctx.response ?? null,
        ms: Date.now() - ctx.started,
      });
    }
  }

  return { handle: traced, inflight: () => inflight };
}
