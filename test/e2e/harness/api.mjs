/**
 * Browser-facing /api/* client + SSE subscription helper for the cross-repo
 * E2E suites. Everything goes through the real viewer; nothing talks to the
 * agent directly.
 */
import assert from "node:assert/strict";

export function createClient(base, token) {
  const subs = new Set();

  function request(p, { method = "GET", body, headers = {}, signal, forceJson = false } = {}) {
    const h = {
      "x-ait-token": token,
      ...((body !== undefined || forceJson) ? { "content-type": "application/json" } : {}),
      ...headers,
    };
    return fetch(`${base}/api${p}`, {
      method,
      headers: h,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal,
    });
  }

  async function json(p, opts) {
    const res = await request(p, opts);
    return { status: res.status, headers: res.headers, body: await res.json() };
  }

  const deliver = async (sid, text, refs = []) =>
    (await json(`/chat/sessions/${sid}/messages`, { method: "POST", body: { text, refs } })).body;

  /** Open one events subscription. `target` may already contain /events?afterSeq=N. */
  async function openEvents(target, { signal } = {}) {
    const path = target.includes("/events") ? target : `${target}/events`;
    const ctrl = new AbortController();
    const res = await fetch(`${base}/api/chat/sessions/${path}`, {
      headers: { "x-ait-token": token },
      signal: ctrl.signal,
    });
    assert.ok(res.ok, `events subscription failed: HTTP ${res.status}`);
    assert.ok(res.body, "events response has no body");

    const waiters = new Set();
    const sub = {
      events: [],
      ended: false,
      close() {
        ctrl.abort();
      },
      /** Resolve with the first matching event at/after `from` (default: all). */
      waitUntil(pred, { from = 0, timeoutMs = 20_000 } = {}) {
        const scan = () => {
          for (let i = from; i < sub.events.length; i++) {
            if (pred(sub.events[i])) return sub.events[i];
          }
          return null;
        };
        const found = scan();
        if (found) return Promise.resolve(found);
        return new Promise((resolve, reject) => {
          const w = { pred, from, resolve };
          w.timer = setTimeout(() => {
            waiters.delete(w);
            reject(new Error(`timeout waiting for event; saw: ${sub.events.map((e) => e.type).join(",")}`));
          }, timeoutMs);
          waiters.add(w);
        });
      },
    };

    const push = (ev) => {
      sub.events.push(ev);
      for (const w of [...waiters]) {
        for (let i = w.from; i < sub.events.length; i++) {
          if (!w.pred(sub.events[i])) continue;
          clearTimeout(w.timer);
          waiters.delete(w);
          w.resolve(sub.events[i]);
          break;
        }
      }
    };

    subs.add(sub);
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    void (async () => {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let i;
          while ((i = buf.indexOf("\n\n")) >= 0) {
            const block = buf.slice(0, i);
            buf = buf.slice(i + 2);
            const line = block.split("\n").find((l) => l.startsWith("data: "));
            if (line) push(JSON.parse(line.slice(6)));
          }
        }
      } catch {
        // aborted by close()
      } finally {
        sub.ended = true;
      }
    })();

    if (signal) signal.addEventListener("abort", () => sub.close(), { once: true });
    return sub;
  }

  function closeAll() {
    for (const s of subs) s.close();
    subs.clear();
  }

  return { base, token, request, json, deliver, openEvents, closeAll };
}

/** Wait for the turn triggered by `receipt` to settle on `done`. */
export function waitTurnEnd(sub, receipt, from = 0, timeoutMs = 30_000) {
  const floor = typeof receipt?.seq === "number" ? receipt.seq - 1 : 0;
  return sub.waitUntil(
    (e) => e.type === "done" && (typeof e.seq !== "number" || e.seq > floor),
    { from, timeoutMs },
  );
}

/**
 * Deliver one /ait command, transparently doing the needsConfirm two-pass
 * round-trip, and return the final command_result event.
 */
export async function runCommand(client, sub, sid, text, command, { timeoutMs = 60_000 } = {}) {
  const from = sub.events.length;
  const receipt = await client.deliver(sid, text);
  assert.ok(receipt.ok || receipt.accepted, `delivery rejected: ${JSON.stringify(receipt)}`);

  const first = await sub.waitUntil(
    (e) => (e.type === "confirm_required" || e.type === "command_result") && e.command === command,
    { from, timeoutMs },
  );

  if (first.type === "confirm_required") {
    assert.ok(first.confirmToken, "confirm_required carries a token");
    const from2 = sub.events.length;
    const secondText = `${text} --confirm-token ${first.confirmToken}`;
    const receipt2 = await client.deliver(sid, secondText);
    assert.ok(receipt2.ok || receipt2.accepted, `confirmed delivery rejected: ${JSON.stringify(receipt2)}`);
    const result = await sub.waitUntil(
      (e) => e.type === "command_result" && e.command === command,
      { from: from2, timeoutMs },
    );
    await waitTurnEnd(sub, receipt2, from2, timeoutMs);
    return { receipt, confirm: first, secondText, result };
  }

  await waitTurnEnd(sub, receipt, from, timeoutMs);
  return { receipt, result: first };
}
