/**
 * The ait-web server stores nothing and talks only to ait-agent: no child
 * processes, no file writes, no LLM host packages, no ait CLI knowledge.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "server");
const sources = fs.readdirSync(SERVER).filter((f) => f.endsWith(".mjs")).map((f) => [f, fs.readFileSync(path.join(SERVER, f), "utf-8")]);

const WRITE_RE = /\b(writeFile|appendFile|mkdir|rm|rename|unlink|createWriteStream)(Sync)?\s*\(/;
/** plan1 v4 spec 5.6 方案①：方案设计的派生标记落在 ait-web 自己的状态文件，
 *  这是 server/ 唯一允许落盘的模块（不写 project-docs，也不写任何 chunk 正文）。 */
const MARKS_STORE = "workflow-orchestrator.mjs";

test("server/ has no child processes and no file writes", () => {
  for (const [f, src] of sources) {
    assert.doesNotMatch(src, /node:child_process|from\s+["']child_process/, f);
    if (f === MARKS_STORE) {
      const writes = [...src.matchAll(new RegExp(WRITE_RE.source, "g"))].map((m) => m[1]);
      assert.deepEqual([...new Set(writes)].sort(), ["mkdir", "rename", "writeFile"], "只做状态文件的原子替换");
      assert.match(src, /本模块除状态文件外不落任何盘/);
      continue;
    }
    assert.doesNotMatch(src, WRITE_RE, f);
  }
});

test("server/ references no LLM host package and no ait CLI", () => {
  for (const [f, src] of sources) {
    assert.doesNotMatch(src, /@earendil-works|@anthropic-ai|@mariozechner|claude-agent-sdk/, f);
    assert.doesNotMatch(src, /runAit|spawn\(|ait-bridge/, f);
  }
});
