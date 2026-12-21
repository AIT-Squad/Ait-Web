import type { CliResult, CommandInfo, HistoryMessage, SessionInfo, SessionSummary } from "../types/spec";
import { trace } from "../logic/trace";
import { request } from "./client";
import { authHeaders } from "./token";

export interface DiscussionPayload {
  layer: "prd" | "fsd" | "tdd";
  rootChunkId: string;
  version: string;
  action: "add" | "modify";
  parent?: string;
}

export interface CodegenPayload {
  tddRootChunkId: string;
  version: string;
}

export interface BackgroundSummary {
  mode: string;
  layer: string;
  target: { id: string; exists: boolean };
  anchors: { id: string; file: string; heading: string; action?: string }[];
  related: { id: string; file: string; heading: string }[];
}

/** Task attached to a session (discussion → chunk draft, codegen → code draft). */
export type SessionTask =
  | ({ type: "discussion" } & DiscussionPayload)
  | ({ type: "codegen" } & CodegenPayload);

export interface OpenSessionResult extends CliResult {
  ok: boolean;
  sessionId?: string;
  provider?: string | null;
  agentStarted?: boolean;
  session?: SessionInfo;
  /** discussion task */
  summary?: BackgroundSummary;
  /** spec-evolution/1 的 PRD：原始诉求尚未记录，等用户的第一条消息再 analyze */
  awaitingRequest?: boolean;
  /** "spec" | "codegen" when a task was activated */
  kind?: "spec" | "codegen";
  /** codegen task */
  targetFile?: string | null;
  sha256?: string | null;
  bytes?: number;
  truncatedAt?: number | null;
  background?: BackgroundEvent;
  warning?: string;
  reactivated?: boolean;
}

const post = <T extends { ok: boolean }>(path: string, body: object) =>
  request<T>(path, { method: "POST", body: JSON.stringify(body) });

/** Every console dialog = a fresh agent session (optionally with a task).
 * v2.0: pass {resumeOf} to continue a history session instead.
 *
 * The endpoint body is `{task}`, not the task itself (PROTOCOL.md §4) — an
 * unwrapped task is silently ignored by the agent, which then answers the
 * first turn without any discussion background / codegen bundle. */
export const openSession = (payload?: SessionTask | { resumeOf: string }) =>
  post<OpenSessionResult>(
    "/chat/sessions",
    payload && "type" in payload ? { task: payload } : (payload ?? {}),
  );

export const listSessions = (limit = 50) =>
  request<{ ok: boolean; sessions?: SessionSummary[]; code?: string; error?: string }>(`/chat/sessions?limit=${limit}`);

/** One session's live state — used to reattach after a page reload instead of
 * opening a new dialog (a running turn keeps producing events for it). */
export const getSessionInfo = (id: string) =>
  request<{ ok: boolean; session?: SessionInfo; code?: string; error?: string }>(
    `/chat/sessions/${encodeURIComponent(id)}`,
  );

export const getSessionMessages = (id: string, afterSeq?: number) =>
  request<
    {
      ok: boolean;
      messages?: HistoryMessage[];
      live?: boolean;
      events?: AgentStreamEvent[];
      nextSeq?: number;
      code?: string;
      error?: string;
    }
  >(
    `/chat/sessions/${encodeURIComponent(id)}/messages${afterSeq !== undefined ? `?afterSeq=${afterSeq}` : ""}`,
  );

export const listCommands = () => request<{ ok: boolean; commands?: CommandInfo[] }>("/commands");

/** Release the agent-side runtime of a session (its history is kept). */
export const closeSession = (sessionId: string) => post<CliResult>(`/chat/sessions/${encodeURIComponent(sessionId)}/close`, {});

export interface BackgroundEvent {
  type: "background";
  task: {
    type: "discussion" | "codegen";
    layer: string;
    version: string;
    target: string;
    action?: "add" | "modify";
    parent?: string | null;
    targetFile?: string | null;
    sha256?: string | null;
    bytes?: number;
    truncatedAt?: number | null;
  };
  summary: BackgroundSummary | null;
  awaitingRequest?: boolean;
  cmd?: string;
}

/** AAP v1 session events (see ait-agent/PROTOCOL.md §5). */
export type AgentStreamEvent =
  | { type: "user_input"; text: string }
  | { type: "busy"; code: string; message?: string }
  /** turnId identifies the LLM turn; offset is the start offset of this
   * fragment inside the turn's full text — used to dedupe after replays. */
  | { type: "text_delta"; text: string; turnId?: number; offset?: number }
  | { type: "tool_use"; name: string; input?: unknown }
  | { type: "tool_denied"; name: string; reason?: string }
  | { type: "draft"; kind?: "chunk" | "code"; markdown: string }
  /** v3：讨论草稿已直写版本工作区（同一写锁与 token 比对链路）。
   * data = core create 回执（file/chunks/path）；用户「确认」＝层 confirm，「不确认」＝discard。 */
  | { type: "draft_written"; kind?: "chunk"; layer?: string; version?: string; target?: string; data?: { file?: string; chunks?: string[]; path?: string } | null; phase?: string | null }
  /** codegen 草案已由服务端直接写入 target_file（项目根，project-docs 同级） */
  | {
      type: "code_written";
      kind?: "code";
      targetFile: string;
      file: string;
      sha256: string;
      bytes: number;
      receipt?: { ok: boolean; code?: string; error?: string | null } | null;
    }
  /** 讨论/codegen 轮结束但没有可解析的围栏（反引号数量/闭合/只提问） */
  | { type: "draft_missing"; kind?: "chunk" | "code"; text?: string }
  | { type: "done"; text?: string; isError?: boolean; aborted?: boolean }
  | { type: "error"; message: string; code?: string }
  | { type: "command_started"; command: string; display: string }
  | {
      type: "command_result";
      command: string;
      ok: boolean;
      data?: unknown;
      error?: string;
      code?: string;
      cmd?: string;
      stage?: string;
      durationMs?: number;
      /** v2.1: 命令执行后的版本 phase，驱动工作流进度（不在前端硬编码）。 */
      phase?: string | null;
    }
  | BackgroundEvent
  | {
      type: "confirm_required";
      command: string;
      args: string[];
      display: string;
      reason?: string;
      impact: string[];
      /** v2.0 one-shot token — replay it as `--confirm-token` to confirm */
      confirmToken?: string;
    }
  | { type: "confirm_resolved"; command: string; token: string }
  | { type: "needs_input"; field: string; options: string[]; message: string; usage?: string }
  /** v2.1: first event of a subscription — the seq this end is caught up to */
  | { type: "ready"; lastSeq: number }
  /** v2.1: core write progress */
  | { type: "progress"; op?: string; message?: string }
  /** v2.1: the session was released; the stream ends right after */
  | { type: "closed"; sessionId?: string; reason?: string };

/** v2.0 receipt of POST …/messages: the delivery answer only. */
export interface DeliveryReceipt {
  ok: boolean;
  accepted?: boolean;
  seq?: number;
  control?: string;
  code?: string;
  error?: string;
}

/** v2.0 delivery: send one message, get the receipt (202 accepted / 409 busy). */
export const sendMessage = (sessionId: string, body: { text: string }) =>
  post<DeliveryReceipt>(`/chat/sessions/${encodeURIComponent(sessionId)}/messages`, body);

/** Serialize an argv array into `/ait` chat text. Values with whitespace or
 * quotes are double-quoted; inside the quotes backslashes and double quotes
 * are escaped — exactly the inverse of the agent's tokenizer (see
 * ait-agent/src/orchestrator/command-parser.mjs). */
export function commandText(args: string[]): string {
  return [
    "/ait",
    ...args.map((a) =>
      /[\s"'\\]/.test(a) ? `"${a.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"` : a,
    ),
  ].join(" ");
}

/** Run a whitelisted agent command as a chat message (v2.0: the former GUI
 * bypass endpoints are session commands now). */
export const sessionCommand = (
  sessionId: string,
  args: string[],
  opts: { confirmToken?: string } = {},
) => {
  const full = opts.confirmToken ? [...args, "--confirm-token", opts.confirmToken] : args;
  return sendMessage(sessionId, { text: commandText(full) });
};

export interface Subscription {
  close: () => void;
  /** resolves when the stream ends (server side or close()) */
  done: Promise<void>;
  /** v2.1: resolves with lastSeq once the `ready` event arrived — replay and
   * live registration are complete, sending from this moment cannot race */
  ready: Promise<number | undefined>;
}

/** v2.1 subscribe: GET …/events[?afterSeq=N] SSE stream (fetch-based, token
 * via header). The agent answers `ready{lastSeq}` first, then replays the
 * afterSeq backlog atomically before the live stream — so a reconnecting
 * client passes the last seen seq and drops duplicate text by (turnId,
 * offset) here. Disconnecting only drops this end; reconnecting is the
 * caller's job (with afterSeq = the last seq it saw). */
export async function subscribeSession(
  sessionId: string,
  onEvent: (ev: AgentStreamEvent) => void,
  opts: { afterSeq?: number; signal?: AbortSignal } = {},
): Promise<Subscription> {
  const id = encodeURIComponent(sessionId);
  const qs = opts.afterSeq !== undefined ? `?afterSeq=${opts.afterSeq}` : "";
  let resolveReady!: (seq: number | undefined) => void;
  const ready = new Promise<number | undefined>((resolve) => {
    resolveReady = resolve;
  });
  const res = await fetch(`/api/chat/sessions/${id}/events${qs}`, {
    headers: authHeaders(),
    signal: opts.signal,
  });
  if (!res.ok || !res.body) {
    // debug trace: the stream never opened (the agent logs every event it does emit)
    trace("sse", { op: "failed", sessionId, afterSeq: opts.afterSeq ?? null, status: res.status });
    let message = `HTTP ${res.status}`;
    if (res.status === 403) {
      message = "令牌失效，请使用 pi 输出的 Console URL 重新打开控制台";
    }
    try {
      const err = await res.json();
      if (err?.error && res.status !== 403) message = `${err.code ?? message} · ${err.error}`;
    } catch {
      // keep the status line
    }
    resolveReady(undefined);
    onEvent({ type: "error", message });
    return { close: () => {}, done: Promise.resolve(), ready };
  }
  let closed = false;
  let onClose: (() => void) | null = null;
  const done = new Promise<void>((resolve) => {
    onClose = () => resolve();
  });
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  /** per-turn dedupe state: turnId → length of the turn text already emitted */
  const turnLen = new Map<number, number>();
  const dedupeDelta = (ev: AgentStreamEvent & { turnId?: number; offset?: number }): AgentStreamEvent | null => {
    if (ev.type !== "text_delta" || typeof ev.turnId !== "number") return ev;
    const len = turnLen.get(ev.turnId) ?? 0;
    const offset = typeof ev.offset === "number" ? ev.offset : len;
    let text = ev.text;
    if (offset < len) {
      // a replayed/merged entry overlaps what we already rendered — keep only the tail
      text = text.slice(len - offset);
      if (!text) return null;
    }
    turnLen.set(ev.turnId, Math.max(len, offset + text.length));
    return text === ev.text ? ev : { ...ev, text };
  };
  const pump = async () => {
    try {
      for (;;) {
        const { done: d, value } = await reader.read();
        if (d || closed) break;
        buf += decoder.decode(value, { stream: true });
        let i: number;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const line = block.split("\n").find((l) => l.startsWith("data: "));
          if (!line) continue; // ": ping" heartbeats
          try {
            const ev = JSON.parse(line.slice(6)) as AgentStreamEvent & { seq?: number };
            if (ev.type === "ready") {
              trace("sse", { op: "open", sessionId, afterSeq: opts.afterSeq ?? null, lastSeq: ev.lastSeq ?? null });
              resolveReady(typeof ev.lastSeq === "number" ? ev.lastSeq : undefined);
              continue; // internal handshake, not for the UI
            }
            const delta = dedupeDelta(ev);
            if (delta) onEvent(delta);
          } catch {
            // skip malformed event
          }
        }
      }
    } catch {
      // network drop — the caller reconnects via done + the last seen seq
    } finally {
      trace("sse", { op: "close", sessionId, afterSeq: opts.afterSeq ?? null });
      resolveReady(undefined);
      onClose?.();
    }
  };
  void pump();
  return {
    close: () => {
      if (closed) return;
      closed = true;
      try {
        reader.cancel();
      } catch {
        // already closed
      }
      res.body?.cancel?.().catch(() => {});
      onClose?.();
    },
    done,
    ready,
  };
}
