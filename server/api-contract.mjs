/**
 * api-contract.mjs — the ait-web server's public interface: an explicit
 * table mapping every browser-facing /api/* endpoint onto the AAP v1 agent
 * protocol (/aap/v1/*, see ../../ait-agent/PROTOCOL.md).
 *
 * The web server stores nothing and implements no business logic: an
 * endpoint that is not listed here does not exist (404), so the server can
 * never become an open proxy. Swapping the agent implementation (pi,
 * Claude SDK, another language) needs no change here as long as it speaks
 * AAP v1.
 *
 * Fields:
 *   method / path   browser side; `:id` = session id ([\w-]{1,128})
 *   upstream        AAP path template
 *   query           query parameters forwarded verbatim (others dropped)
 *   stream          true → SSE, no upstream timeout, dropped on disconnect
 *                   (the agent removes only that subscriber end)
 *   tier            upstream timeout class (see TIMEOUTS)
 *
 * v2.0: chat messages are delivered for a receipt (non-streaming); the
 * execution output goes to the /events subscription. The former bypass
 * endpoints (exec / write chunk / acceptance / commit / resume / abort)
 * and the specgraph/impact forwards are gone — they are session commands
 * (sendMessage) or /api/info now.
 */

export const AGENT_PROTOCOL = "aap/1";
export const AGENT_PREFIX = "/aap/v1";
export const MAX_BODY_BYTES = 2 * 1024 * 1024;

/** Upstream budgets — always longer than the agent's own CLI budgets
 * (read 120s / write 900s, never killed) so the agent answers first. */
export const TIMEOUTS = {
  read: 150_000,
  write: 960_000,
};

const ID = "([\\w-]{1,128})";

/** The page's debug-trace intake (never itself traced). */
export const DEBUG_LOG_PATH = "/api/debug/log";

/** @typedef {{method: "GET"|"POST", path: string, upstream: string, query?: string[], stream?: boolean, tier: "read"|"write"}} Route */

/** @type {Route[]} */
export const ROUTES = [
  { method: "GET", path: "/api/boot", upstream: "/boot", tier: "read" }, // deprecated: kept for the handshake
  { method: "GET", path: "/api/commands", upstream: "/commands", tier: "read" },
  { method: "POST", path: "/api/info", upstream: "/info", tier: "read" },
  { method: "POST", path: "/api/chat/sessions", upstream: "/sessions", tier: "write" },
  { method: "GET", path: "/api/chat/sessions", upstream: "/sessions", query: ["limit"], tier: "read" },
  { method: "GET", path: "/api/chat/sessions/:id", upstream: "/sessions/:id", tier: "read" },
  { method: "GET", path: "/api/chat/sessions/:id/messages", upstream: "/sessions/:id/messages", query: ["afterSeq"], tier: "read" },
  { method: "POST", path: "/api/chat/sessions/:id/messages", upstream: "/sessions/:id/messages", tier: "write" },
  { method: "GET", path: "/api/chat/sessions/:id/events", upstream: "/sessions/:id/events", query: ["afterSeq"], stream: true, tier: "read" },
  { method: "POST", path: "/api/chat/sessions/:id/close", upstream: "/sessions/:id/close", tier: "read" },
  // debug trace: the page's own trace events, forwarded to the agent — which owns the
  // debug log file (the ait-web server itself writes no file)
  { method: "POST", path: DEBUG_LOG_PATH, upstream: "/debug/log", tier: "write" },
];

const COMPILED = ROUTES.map((r) => ({ ...r, re: new RegExp(`^${r.path.replace(":id", ID)}$`) }));

/**
 * 第四版（plan1 v4）：本地编排路由（不转发 agent，由 router 直接交给
 * workflow-orchestrator）——WorkflowState 由服务端给出，前端只渲染：
 *   GET  /workflow/status   mode + run + 执行日志 + WorkflowState
 *   POST /workflow/mode     {mode: auto|manual}
 *   POST /workflow/step     {action, chunkId?}   阶段动作
 *   POST /workflow/chunk    {action, chunkId, …} 右击 chunk 的动作
 * 封闭性原则不变——未列出即 404；浏览器侧仍需过 http-guard（token/Origin/JSON）后才进入这里。
 * @typedef {{method: "GET"|"POST", path: string, tier: "read"|"write", handler: string}} LocalRoute
 * @type {LocalRoute[]}
 */
export const LOCAL_ROUTES = [
  { method: "GET", path: "/api/workflow/status", tier: "read", handler: "status" },
  { method: "POST", path: "/api/workflow/mode", tier: "write", handler: "setMode" },
  { method: "POST", path: "/api/workflow/step", tier: "write", handler: "step" },
  { method: "POST", path: "/api/workflow/chunk", tier: "write", handler: "chunk" },
  // plan1 第九版本：登记当前可见会话（只存 id，不落盘）；编排器复用该会话执行命令，
  // 使自动链 / 编排型动作的过程与结果也显示在右侧对话里。
  { method: "POST", path: "/api/workflow/session", tier: "read", handler: "session" },
];

const LOCAL_COMPILED = LOCAL_ROUTES.map((r) => ({ ...r, re: new RegExp(`^${r.path}$`) }));

/** @returns {{route: LocalRoute} | {error: "METHOD_NOT_ALLOWED"} | null} */
export function resolveLocalRoute(method, pathname) {
  let pathMatched = false;
  for (const r of LOCAL_COMPILED) {
    if (!r.re.exec(pathname)) continue;
    pathMatched = true;
    if (r.method === method) return { route: r };
  }
  return pathMatched ? { error: "METHOD_NOT_ALLOWED" } : null;
}

/**
 * @returns {{route: Route, upstreamPath: string} | {error: "NOT_FOUND"|"METHOD_NOT_ALLOWED"}}
 */
export function resolveRoute(method, pathname, searchParams) {
  let pathMatched = false;
  for (const r of COMPILED) {
    const m = r.re.exec(pathname);
    if (!m) continue;
    pathMatched = true;
    if (r.method !== method) continue;
    let upstreamPath = AGENT_PREFIX + r.upstream.replace(":id", m[1] ?? "");
    const q = new URLSearchParams();
    for (const key of r.query ?? []) {
      const v = searchParams.get(key);
      if (v !== null) q.set(key, v);
    }
    const qs = q.toString();
    if (qs) upstreamPath += `?${qs}`;
    return { route: r, upstreamPath };
  }
  return { error: pathMatched ? "METHOD_NOT_ALLOWED" : "NOT_FOUND" };
}
