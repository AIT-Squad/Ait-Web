/** 诊断跟踪：右击 → 右键菜单 → 命令表单 → 提交 这条链路上的关键事件，以及页面发出的
 *  每个 /api 请求的结果（见 api/client.ts）。
 *
 *  用于核对「右击的是哪个 chunk」「表单打开时布局是否刚变过」「实际提交的命令是什么」。
 *  每条事件输出到浏览器控制台（前缀 [ait-trace]），在 localStorage 里保留最近 200 条，
 *  控制台执行 `copy(localStorage.getItem("ait-trace"))` 即可取出来；同时批量上报到
 *  `POST /api/debug/log`，由 ait-agent 写进项目的 debug 日志文件，与 web / agent / core
 *  各链路的记录落在同一份文件里（上报失败只丢弃，不影响页面）。 */

import { authHeaders, hasToken } from "../api/token";

const KEY = "ait-trace";
const LIMIT = 200;
/** 上报批次：攒满 BATCH 条或间隔 FLUSH_MS 毫秒发一次 */
const BATCH = 20;
const FLUSH_MS = 500;

type TraceEvent = { t: number; kind: string; [k: string]: unknown };

let queue: TraceEvent[] = [];
let timer: number | null = null;
let sending = false;

async function flush(): Promise<void> {
  if (timer !== null) {
    window.clearTimeout(timer);
    timer = null;
  }
  // 没有令牌就发不出去：直接清空，避免队列无界增长
  if (!queue.length || sending || !hasToken()) {
    if (!hasToken()) queue = [];
    return;
  }
  sending = true;
  const entries = queue.splice(0, BATCH).map(({ t, kind, ...data }) => ({ kind, data: { ...data, at: t } }));
  try {
    await fetch("/api/debug/log", { method: "POST", headers: authHeaders(), body: JSON.stringify({ entries }), keepalive: true });
  } catch {
    // 上报失败：这一批丢弃
  } finally {
    sending = false;
  }
  if (queue.length) void flush();
}

export function trace(kind: string, data: Record<string, unknown> = {}): void {
  const ev: TraceEvent = { t: Date.now(), kind, ...data };
  console.debug("[ait-trace]", kind, data);
  try {
    const prev = JSON.parse(localStorage.getItem(KEY) ?? "[]") as TraceEvent[];
    localStorage.setItem(KEY, JSON.stringify([...prev, ev].slice(-LIMIT)));
  } catch {
    // storage unavailable：只保留控制台输出
  }
  queue.push(ev);
  if (queue.length > LIMIT) queue.splice(0, queue.length - LIMIT);
  if (timer === null) timer = window.setTimeout(() => void flush(), FLUSH_MS);
}

window.addEventListener("pagehide", () => void flush());
