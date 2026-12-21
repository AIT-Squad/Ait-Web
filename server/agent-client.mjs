/**
 * agent-client.mjs — the only upstream of the ait-web server: one loopback
 * ait-agent speaking AAP v1.
 *
 *   - the agent URL must be http://127.0.0.1:<port> or http://localhost:<port>
 *     (no other host is ever contacted — the forwarder cannot be turned into
 *     an SSRF primitive);
 *   - x-aap-secret is injected server-side; browser headers (cookies,
 *     Origin, Sec-Fetch-*, the console token) are never forwarded;
 *   - request and response bodies are streamed, never buffered; SSE is
 *     passed through as-is and aborted upstream when the browser goes away;
 *   - connection failures map to 502 AGENT_UNAVAILABLE, budget overruns to
 *     504 AGENT_TIMEOUT.
 *
 * v3 workflow: besides `forward` (browser⇄agent passthrough) this module
 * exposes the orchestrator's programmatic channel — `call()` (JSON
 * request/response) and `subscribeEvents()` (agent SSE with a promise-based
 * waiter). Same loopback + secret plumbing; browser requests never reach it.
 */
import http from "node:http";

import { AGENT_PREFIX, MAX_BODY_BYTES, TIMEOUTS } from "./api-contract.mjs";

const LOOPBACK = new Set(["127.0.0.1", "localhost"]);
const PASS_RESPONSE_HEADERS = ["content-type", "cache-control", "x-content-type-options"];
/** debug trace: at most this many characters of a streamed body are copied into the log */
const DEBUG_TAP_CHARS = 8 * 1024;

/** Same switch as ait-agent's core/debug-log.mjs (the rule is mirrored because the
 *  ait-web server may not import the agent: it stays a stateless forwarder). */
function debugEnabled() {
  const v = process.env.AIT_DEBUG_LOG;
  if (v === "0") return false;
  if (v === "1") return true;
  return !process.env.NODE_TEST_CONTEXT;
}

/** @returns {{host: string, port: number, origin: string}} */
export function parseAgentUrl(raw) {
  let u;
  try {
    u = new URL(String(raw));
  } catch {
    throw new Error(`agent URL is not a valid URL: ${raw}`);
  }
  if (u.protocol !== "http:" || !LOOPBACK.has(u.hostname) || !u.port || (u.pathname !== "/" && u.pathname !== "") || u.search || u.username) {
    throw new Error("agent URL must be http://127.0.0.1:<port> or http://localhost:<port>");
  }
  return { host: u.hostname, port: Number(u.port), origin: `http://${u.hostname}:${u.port}` };
}

function sendJson(res, status, payload) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(payload));
}

/**
 * @param {{url: string, secret: string}} opts
 */
export function createAgentClient({ url, secret }) {
  const target = parseAgentUrl(url);
  const keepAlive = new http.Agent({ keepAlive: true, maxSockets: 32 });

  // ── debug trace (web → agent) ──────────────────────────────────────────────
  // The ait-web server keeps no file: its own trace entries are posted to the agent,
  // which owns the debug log (ait-agent/src/core/debug-log.mjs). Fire-and-forget,
  // strictly in order; a failed post is dropped — logging never breaks a request.
  let debugQueue = Promise.resolve();
  const debug = {
    enabled: debugEnabled(),
    log(kind, data = {}) {
      if (!this.enabled) return;
      debugQueue = debugQueue.then(() => call("POST", "/debug/log/web", { pid: process.pid, entry: { kind, data } }, { timeoutMs: 5_000 })).catch(() => {});
    },
  };

  function request(method, path, headers = {}) {
    return http.request({
      host: target.host,
      port: target.port,
      method,
      path,
      agent: keepAlive,
      headers: { "x-aap-secret": secret, accept: "application/json, text/event-stream", ...headers },
    });
  }

  /** GET /aap/v1/health → parsed JSON (throws on transport errors). */
  function health({ timeoutMs = 3000 } = {}) {
    return new Promise((resolve, reject) => {
      const req = request("GET", `${AGENT_PREFIX}/health`);
      const timer = setTimeout(() => req.destroy(new Error("health check timed out")), timeoutMs);
      req.on("response", (up) => {
        let text = "";
        up.setEncoding("utf-8");
        up.on("data", (c) => (text += c));
        up.on("end", () => {
          clearTimeout(timer);
          try {
            resolve({ status: up.statusCode, body: JSON.parse(text) });
          } catch {
            reject(new Error(`health: non-JSON response (HTTP ${up.statusCode})`));
          }
        });
      });
      req.on("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
      req.end();
    });
  }

  /**
   * Stream one browser request to the agent and the answer back.
   * @param {import("node:http").IncomingMessage} req
   * @param {import("node:http").ServerResponse} res
   * @param {{route: import("./api-contract.mjs").Route, upstreamPath: string, ctx?: object}} resolved
   *   `ctx` (debug trace) collects what went upstream and what came back: the streams
   *   themselves stay unbuffered, only a bounded copy is kept for the log.
   * @returns {Promise<void>} settles when the exchange is over
   */
  function forward(req, res, { route, upstreamPath, ctx }) {
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (!done) {
          done = true;
          resolve();
        }
      };
      /** append to a bounded copy: `…` marks a body that was cut off */
      const tap = (text, chunk) => {
        if (text?.endsWith("…")) return text;
        const next = (text ?? "") + chunk;
        return next.length > DEBUG_TAP_CHARS ? `${next.slice(0, DEBUG_TAP_CHARS)}…` : next;
      };
      const headers = {};
      if (req.method === "POST") headers["content-type"] = "application/json";
      const up = request(route.method, upstreamPath, headers);

      let timer = null;
      if (!route.stream) {
        timer = setTimeout(() => up.destroy(Object.assign(new Error("agent timeout"), { code: "AGENT_TIMEOUT" })), TIMEOUTS[route.tier]);
        timer.unref?.();
      }

      // browser went away before we finished → stop the upstream work
      res.on("close", () => {
        if (ctx) ctx.aborted = !res.writableFinished;
        if (!res.writableFinished) up.destroy();
        finish();
      });

      up.on("response", (upRes) => {
        clearTimeout(timer);
        res.statusCode = upRes.statusCode ?? 502;
        for (const h of PASS_RESPONSE_HEADERS) {
          const v = upRes.headers[h];
          if (v !== undefined) res.setHeader(h, v);
        }
        if (route.stream) {
          res.setHeader("Connection", "keep-alive");
          res.flushHeaders?.();
        }
        if (ctx) {
          ctx.upstream = { status: upRes.statusCode, ...(route.stream ? { stream: true } : {}) };
          if (!route.stream) upRes.on("data", (c) => (ctx.upstream.response = tap(ctx.upstream.response, c.toString("utf-8"))));
        }
        upRes.on("error", () => res.destroy());
        upRes.pipe(res);
        upRes.on("end", finish);
      });

      up.on("error", (err) => {
        clearTimeout(timer);
        if (ctx) ctx.error = { code: err.code ?? "AGENT_UNAVAILABLE", message: err.message };
        if (done) return; // we aborted it ourselves (browser gone / body too large)
        if (res.headersSent) {
          res.destroy();
        } else if (err.code === "AGENT_TIMEOUT") {
          sendJson(res, 504, { ok: false, code: "AGENT_TIMEOUT", error: `ait-agent 未在 ${TIMEOUTS[route.tier] / 1000}s 内响应` });
        } else if (!res.destroyed) {
          console.error(`[ait-web] agent unavailable: ${err.message}`);
          sendJson(res, 502, { ok: false, code: "AGENT_UNAVAILABLE", error: `无法连接 ait-agent（${target.origin}）：${err.message}` });
        }
        finish();
      });

      if (req.method !== "POST") {
        up.end();
        return;
      }
      let size = 0;
      req.on("data", (buf) => {
        size += buf.length;
        if (size > MAX_BODY_BYTES) {
          up.destroy();
          req.destroy();
          if (!res.headersSent) sendJson(res, 413, { ok: false, code: "BODY_TOO_LARGE", error: `request body exceeds ${MAX_BODY_BYTES} bytes` });
          finish();
          return;
        }
        if (ctx) ctx.body = tap(ctx.body, buf.toString("utf-8"));
        up.write(buf);
      });
      req.on("end", () => up.end());
      req.on("error", () => up.destroy());
    });
  }

  /**
   * Programmatic JSON call for the workflow orchestrator (v3): one AAP v1
   * endpoint, parsed response. Never used for browser passthrough.
   * @param {"GET"|"POST"} method
   * @param {string} aapPath path under /aap/v1 (no prefix needed if given)
   * @param {object|null} body JSON body for POST
   * @returns {Promise<{status: number, body: object}>} rejects on transport errors
   */
  function call(method, aapPath, body = null, { timeoutMs = 150_000 } = {}) {
    const path_ = aapPath.startsWith("/") ? `${AGENT_PREFIX}${aapPath}` : aapPath;
    const p = new Promise((resolve, reject) => {
      const headers = {};
      if (method === "POST") headers["content-type"] = "application/json";
      const req = request(method, path_, headers);
      const timer = setTimeout(() => req.destroy(Object.assign(new Error("call timed out"), { code: "AGENT_TIMEOUT" })), timeoutMs);
      timer.unref?.();
      req.on("response", (up) => {
        let text = "";
        up.setEncoding("utf-8");
        up.on("data", (c) => (text += c));
        up.on("end", () => {
          clearTimeout(timer);
          try {
            resolve({ status: up.statusCode ?? 502, body: JSON.parse(text) });
          } catch {
            reject(new Error(`call ${path_}: non-JSON response (HTTP ${up.statusCode})`));
          }
        });
      });
      req.on("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
      req.end(method === "POST" ? JSON.stringify(body ?? {}) : undefined);
    });
    // debug trace: an orchestrator call that never got a (valid) answer — the agent
    // logs every request it does receive, so only the transport failures are ours
    if (path_.includes("/debug/log")) return p;
    return p.catch((err) => {
      debug.log("call.error", { method, path: path_, body, error: { code: err.code ?? null, message: err.message } });
      throw err;
    });
  }

  /**
   * Subscribe one agent session's event stream for the orchestrator.
   * Returns a waiter-style handle: `events` (parsed, in order), `waitFor(pred,
   * timeoutMs)` and `close()`. Long-lived; the caller must close it.
   * @param {string} sessionId
   */
  function subscribeEvents(sessionId) {
    const state = { events: [], closed: false, close() {
      if (!state.closed) {
        state.closed = true;
        ctrl.abort();
      }
    } };
    const ctrl = new AbortController();
    const waiters = [];
    const push = (ev) => {
      state.events.push(ev);
      // 只摘除匹配本事件的 waiter；不匹配的留在队列里等后续事件
      // （splice(0) 全清会把等 draft_written 的 waiter 在 user_input 到达时丢掉）
      for (let i = waiters.length - 1; i >= 0; i--) {
        const w = waiters[i];
        if (w.pred(ev)) {
          waiters.splice(i, 1);
          w.resolve(ev);
        }
      }
    };
    /** 订阅就绪（SSE 连接建立且 agent 已注册本订阅端）后才可投递，避免事件早于订阅丢失。 */
    let readyResolve = null;
    state.ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("subscribeEvents: ready timeout")), 15_000);
      timer.unref?.();
      readyResolve = (err) => {
        clearTimeout(timer);
        if (err) reject(err);
        else resolve();
      };
    });
    state.waitFor = (pred, timeoutMs = 960_000) =>
      new Promise((resolve, reject) => {
        const hit = state.events.find(pred);
        if (hit) return resolve(hit);
        const w = { pred, resolve: (ev) => {
          clearTimeout(timer);
          resolve(ev);
        } };
        const timer = setTimeout(() => {
          const i = waiters.indexOf(w);
          if (i >= 0) waiters.splice(i, 1);
          reject(new Error(`timeout waiting events: ${state.events.map((e) => e.type).join(",")}`));
        }, timeoutMs);
        timer.unref?.();
        waiters.push(w);
      });
    const done = fetch(`http://${target.host}:${target.port}${AGENT_PREFIX}/sessions/${encodeURIComponent(sessionId)}/events`, {
      headers: { "x-aap-secret": secret, accept: "text/event-stream" },
      signal: ctrl.signal,
    }).then((res) => {
      if (!res.ok) throw new Error(`subscribeEvents: HTTP ${res.status}`);
      readyResolve?.(null);
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      (async () => {
        try {
          for (;;) {
            const { done: d, value } = await reader.read();
            if (d) break;
            buf += dec.decode(value, { stream: true });
            let i;
            while ((i = buf.indexOf("\n\n")) >= 0) {
              const block = buf.slice(0, i);
              buf = buf.slice(i + 2);
              const line = block.split("\n").find((l) => l.startsWith("data: "));
              if (line) {
                try {
                  push(JSON.parse(line.slice(6)));
                } catch {
                  // non-JSON data line (heartbeats are `: ping` comments)
                }
              }
            }
          }
        } catch {
          // aborted or upstream closed
        } finally {
          state.closed = true;
        }
      })();
    }).catch((err) => {
      readyResolve?.(err);
      state.closed = true;
    });
    state.settled = done;
    return state;
  }

  return { target, health, forward, call, subscribeEvents, debug, close: () => keepAlive.destroy() };
}
