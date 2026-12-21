/**
 * Scripted LlmAdapter for E2E: deterministic replies (same as the built-in
 * fake) plus three test-only capabilities:
 *   - "TOOLS" in the user text emits tool_use + tool_denied events;
 *   - "DRIFT" flips FAKE_GATEWAY_TOKEN so the next commit re-prepare is stale;
 *   - every model prompt is logged locally, proving no real LLM was called.
 *
 * Registered via AIT_AGENT_ADAPTER_MODULES and selected with --adapter scripted.
 */
import fs from "node:fs";
import { pathToFileURL } from "node:url";

import { FAKE_ADAPTER_MODULE } from "../harness/paths.mjs";

const { createFakeAdapter, defaultReply } = await import(pathToFileURL(FAKE_ADAPTER_MODULE).href);
const USER_MARK = "[用户消息]\n";

export const ADAPTER_ID = "scripted";

function userPart(text) {
  const i = text.lastIndexOf(USER_MARK);
  return i >= 0 ? text.slice(i + USER_MARK.length) : text;
}

export function createAdapter() {
  const base = createFakeAdapter({
    reply: (text) => defaultReply(text),
    delayMs: Number(process.env.FAKE_ADAPTER_DELAY_MS ?? 0),
  });
  let driftArmed = false;

  return {
    ...base,
    id: "scripted",
    async *prompt(id, text) {
      const file = process.env.AIT_SCRIPTED_PROMPTS_FILE;
      if (file) fs.appendFileSync(file, `${JSON.stringify({ ts: new Date().toISOString(), text })}\n`);

      const user = userPart(text);
      if (user.includes("DRIFT")) {
        process.env.FAKE_GATEWAY_TOKEN = `drift-${Date.now()}`;
        driftArmed = true;
      } else if (driftArmed) {
        delete process.env.FAKE_GATEWAY_TOKEN;
        driftArmed = false;
      }

      if (user.includes("TOOLS")) {
        yield { type: "tool_use", name: "read", input: { path: "project-docs/.meta/config.yaml" } };
        yield { type: "tool_denied", name: "bash", reason: "ait-agent: read-only session — bash denied" };
      }
      for await (const ev of base.prompt(id, text)) yield ev;
    },
  };
}
