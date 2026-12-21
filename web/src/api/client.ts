import type { BootInfo, CliResult, ImpactResult, SpecgraphResponse, WorkflowStatus } from "../types/spec";
import { trace } from "../logic/trace";
import { authHeaders } from "./token";

/** Every API response carries {ok, code?, error?}. Non-2xx statuses still
 * carry that JSON body (e.g. 409 CONFIRM_REQUIRED / WRITE_BUSY); when the
 * body is missing or not JSON the failure is normalized to
 * {ok:false, code:"HTTP_<status>"} so callers never crash on res.json(). */
export async function request<T extends { ok: boolean }>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  const method = init?.method ?? "GET";
  const started = Date.now();
  // debug trace: what the page sent and how the call ended (the response bodies
  // themselves are recorded on the server side, in web / agent entries)
  const note = (result: Record<string, unknown>) => trace("http", { method, path, body: init?.body, ms: Date.now() - started, ...result });
  try {
    res = await fetch(`/api${path}`, {
      ...init,
      headers: { ...authHeaders(), ...(init?.headers ?? {}) },
    });
  } catch (err) {
    note({ ok: false, code: "NETWORK_ERROR", error: `无法连接 ait-web 服务端：${(err as Error).message}` });
    return { ok: false, code: "NETWORK_ERROR", error: `无法连接 ait-web 服务端：${(err as Error).message}` } as unknown as T;
  }
  const text = await res.text().catch(() => "");
  try {
    const body = JSON.parse(text);
    if (body && typeof body === "object" && typeof body.ok === "boolean") {
      note({ ok: body.ok, code: body.code ?? null, error: body.error ?? null, status: res.status });
      return body as T;
    }
  } catch {
    // fall through
  }
  const fallback = {
    ok: false,
    code: `HTTP_${res.status}`,
    error: text.slice(0, 200) || res.statusText || `HTTP ${res.status}`,
  };
  note({ ok: false, code: fallback.code, error: fallback.error, status: res.status });
  return fallback as unknown as T;
}

export const getBoot = () => request<BootInfo>("/boot");

export const INFO_TYPES = [
  "state",
  "versions",
  "version",
  "graph",
  "relations",
  "deps",
  "impact",
  "search",
  "summary",
  "validate",
] as const;
export type InfoType = (typeof INFO_TYPES)[number];

/** getInfo: the v2.0 all-in-one read surface (POST /api/info). */
export const info = <T extends { ok: boolean }>(type: InfoType, params: Record<string, unknown> = {}) =>
  request<T & { type: InfoType }>("/info", { method: "POST", body: JSON.stringify({ type, params }) });

/** Spec graph (via getInfo) — files → splits → edges, straight from the CLI. */
export const getSpecgraph = (version: string) => info<SpecgraphResponse>("graph", { version });

/** impact closure (via getInfo) — same body shape the old /api/impact had. */
export const getImpact = (target: string) => info<ImpactResult>("impact", { chunk: target });

// ── plan1 v4 workflow（server 本地编排路由，不转发 agent）──────────────────
// 服务端是唯一真相：每个调用都返回完整 WorkflowStatus（含 state）；
// 互斥拒绝（RUN_ACTIVE / AUTO_ACTIVE）回 409，request() 仍原样返回 JSON 体。

/** 当前模式 + run + 执行日志 + WorkflowState。 */
export const getWorkflowStatus = () => request<WorkflowStatus>("/workflow/status");

/** 切换模式：auto = PRD 锁定后从当前阶段连续执行到版本合并；manual = 当前动作执行完即停。 */
export const setWorkflowMode = (mode: "manual" | "auto") =>
  request<WorkflowStatus>("/workflow/mode", { method: "POST", body: JSON.stringify({ mode }) });

/** 阶段动作：lock-prd / gen-fsd / lock-fsd / redesign-fsd / continue / design-tdd /
 *  lock-tdd / codegen / version-confirm / merge / discard / revert；chunkId 限定单个 FSD。 */
export const workflowStep = (action: string, chunkId?: string) =>
  request<WorkflowStatus>("/workflow/step", { method: "POST", body: JSON.stringify({ action, ...(chunkId ? { chunkId } : {}) }) });

/** chunk 动作（右键菜单）：decompose / mark-done / design-tdd / redesign-tdd。 */
export const workflowChunk = (action: string, chunkId: string) =>
  request<WorkflowStatus>("/workflow/chunk", { method: "POST", body: JSON.stringify({ action, chunkId }) });

/** 第九版本：登记当前可见会话（只存 id），编排器优先把命令投递到这里，过程与结果回显在对话。 */
export const registerWorkflowSession = (sessionId: string) =>
  request<{ ok: boolean; sessionId?: string }>("/workflow/session", { method: "POST", body: JSON.stringify({ sessionId }) });
