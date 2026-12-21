/**
 * Local mock of the pi SDK, injected via AIT_PI_SDK so the REAL pi adapter
 * (read-only guard, JSONL sessions, event mapping) runs end-to-end without
 * loading any LLM host package or making a network request.
 *
 * Mirrors the SDK surface createPiAdapter() uses; adapted from
 * ait-pi/test/adapter-contract.test.mjs.
 */
import fs from "node:fs";
import path from "node:path";

const META_TYPE = "ait-meta";
const F4 = "````";
const files = new Map(); // session id → jsonl path
const entriesByFile = new Map(); // jsonl path → entries[]
let counter = 0;

export function getAgentDir() {
  return process.cwd();
}

function flush(file, entries) {
  if (!file) return;
  fs.writeFileSync(file, `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`);
}

class SM {
  constructor(id, dir, file = null) {
    this.id = id;
    this.dir = dir;
    this.file = file;
    this.entries = file && entriesByFile.has(file) ? [...entriesByFile.get(file)] : [];
  }

  static create(_cwd, dir) {
    const sm = new SM(`pi-e2e-${++counter}`, dir, path.join(dir, `pi-e2e-${counter}.jsonl`));
    files.set(sm.id, sm.file);
    entriesByFile.set(sm.file, sm.entries);
    return sm;
  }

  static inMemory() {
    return new SM("mem", null, null);
  }

  static open(file, dir) {
    if (!entriesByFile.has(file)) {
      entriesByFile.set(file, [{ type: "custom", customType: META_TYPE, data: { kind: "chat" } }]);
    }
    return new SM(path.basename(file, ".jsonl"), dir, file);
  }

  static findById(_cwd, id) {
    return files.get(id) ?? null;
  }

  static async list(_cwd, dir) {
    return [...files.entries()]
      .filter(([, file]) => file.startsWith(dir + path.sep))
      .map(([id, file]) => ({
        id,
        path: file,
        name: null,
        created: new Date().toISOString(),
        modified: new Date().toISOString(),
        messageCount: entriesByFile.get(file)?.filter((e) => e.type === "message").length ?? 0,
      }));
  }

  appendCustomEntry(customType, data) {
    this.entries.push({ type: "custom", customType, data });
    if (this.file) entriesByFile.set(this.file, this.entries);
    flush(this.file, this.entries);
  }

  getEntries() {
    return this.entries;
  }

  getBranch() {
    return this.entries;
  }
}

export const SessionManager = SM;

export class DefaultResourceLoader {
  constructor(opts) {
    this.opts = opts;
  }
  async reload() {}
}

export async function createAgentSession({ sessionManager, resourceLoader }) {
  const guardHandlers = [];
  for (const f of resourceLoader?.opts?.extensionFactories ?? []) {
    f.factory({ on: (evt, h) => { if (evt === "tool_call") guardHandlers.push(h); } });
  }

  const listeners = new Set();
  const emit = (ev) => { for (const l of listeners) l(ev); };
  let aborted = false;

  const session = {
    sessionId: sessionManager.id,
    model: { provider: "mock", id: "scripted" },
    modelRuntime: { getAuth: async () => ({ apiKey: "local-mock" }) },
    isStreaming: false,
    messages: [],
    subscribe(l) {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    async prompt(text) {
      const file = process.env.AIT_MOCK_PI_PROMPTS_FILE;
      if (file) fs.appendFileSync(file, `${JSON.stringify({ ts: new Date().toISOString(), text })}\n`);

      const mark = "[用户消息]\n";
      const at = text.lastIndexOf(mark);
      const user = at >= 0 ? text.slice(at + mark.length) : text;
      const wantsTools = user.includes("TOOLS");
      const wantsDraft = user.includes("DRAFT");
      const parts = [`收到：${user.slice(0, 60)}`];
      if (wantsDraft) {
        parts.push(`${F4}ait-chunk\n<!-- @id:[PRD]-demo -->\n# demo\n\`\`\`yaml\ntarget_file: src/demo.ts\n\`\`\`\n${F4}`);
      }
      const full = parts.join("\n");

      sessionManager.entries.push({
        type: "message",
        message: { role: "user", content: text, timestamp: Date.now() },
      });

      if (wantsTools) {
        emit({ type: "tool_execution_start", toolName: "read", args: { path: "project-docs/.meta/config.yaml" } });
        for (const h of guardHandlers) void h({ toolName: "bash", input: { command: "rm -rf /" } });
      }

      const half = Math.ceil(full.length / 2);
      emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: full.slice(0, half) } });
      if (aborted) return;
      emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: full.slice(half) } });

      const msg = {
        role: "assistant",
        content: [{ type: "text", text: full }],
        stopReason: "stop",
        timestamp: Date.now(),
      };
      session.messages.push(msg);
      sessionManager.entries.push({ type: "message", message: msg });
      if (sessionManager.file) entriesByFile.set(sessionManager.file, sessionManager.entries);
      flush(sessionManager.file, sessionManager.entries);
    },
    getLastAssistantText: () => session.messages.at(-1)?.content?.at(-1)?.text ?? "",
    async abort() {
      aborted = true;
    },
    dispose() {},
    setSessionName() {},
  };
  return { session };
}
