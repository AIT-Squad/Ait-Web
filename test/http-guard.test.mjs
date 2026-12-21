import assert from "node:assert/strict";
import { test } from "node:test";

import { checkApiRequest, parseDevOrigin, tokenMatches } from "../server/http-guard.mjs";

const TOKEN = "a".repeat(32);

function req({ method = "GET", host = "127.0.0.1:5173", headers = {}, port = 5173 } = {}) {
  return {
    method,
    socket: { localPort: port },
    headers: { host, "x-ait-token": TOKEN, ...headers },
  };
}

test("same-origin request with token passes", () => {
  assert.deepEqual(checkApiRequest(req(), { token: TOKEN }), { ok: true });
  assert.equal(checkApiRequest(req({ host: "localhost:5173" }), { token: TOKEN }).ok, true);
  const post = req({
    method: "POST",
    headers: { "content-type": "application/json; charset=utf-8", origin: "http://127.0.0.1:5173", "sec-fetch-site": "same-origin" },
  });
  assert.equal(checkApiRequest(post, { token: TOKEN }).ok, true);
});

test("DNS rebinding host is rejected", () => {
  const r = checkApiRequest(req({ host: "evil.example:5173" }), { token: TOKEN });
  assert.equal(r.code, "FORBIDDEN_HOST");
  assert.equal(checkApiRequest(req({ host: "127.0.0.1:9999" }), { token: TOKEN }).code, "FORBIDDEN_HOST");
});

test("cross-origin / cross-site requests are rejected", () => {
  assert.equal(checkApiRequest(req({ headers: { origin: "http://evil.example" } }), { token: TOKEN }).code, "FORBIDDEN_ORIGIN");
  assert.equal(checkApiRequest(req({ headers: { origin: "null" } }), { token: TOKEN }).code, "FORBIDDEN_ORIGIN");
  assert.equal(checkApiRequest(req({ headers: { "sec-fetch-site": "cross-site" } }), { token: TOKEN }).code, "FORBIDDEN_ORIGIN");
});

test("token only from header, compared safely", () => {
  assert.equal(checkApiRequest(req({ headers: { "x-ait-token": "" } }), { token: TOKEN }).code, "FORBIDDEN");
  assert.equal(checkApiRequest(req({ headers: { "x-ait-token": "b".repeat(32) } }), { token: TOKEN }).code, "FORBIDDEN");
  assert.equal(checkApiRequest(req({ headers: { "x-ait-token": "a" } }), { token: TOKEN }).code, "FORBIDDEN");
  assert.equal(tokenMatches(undefined, TOKEN), false);
  assert.equal(tokenMatches(TOKEN, ""), false);
});

test("mutations must be application/json", () => {
  const r = checkApiRequest(req({ method: "POST", headers: { "content-type": "text/plain" } }), { token: TOKEN });
  assert.equal(r.code, "UNSUPPORTED_MEDIA_TYPE");
  assert.equal(r.status, 415);
  assert.equal(checkApiRequest(req({ method: "POST" }), { token: TOKEN }).code, "UNSUPPORTED_MEDIA_TYPE");
});

test("0.0.0.0 mode accepts any Host but keeps same-origin and token checks", () => {
  const opts = { token: TOKEN, allowAnyHost: true };
  const lan = { host: "192.0.2.10:5173" };
  assert.equal(checkApiRequest(req(lan), opts).ok, true);
  assert.equal(checkApiRequest(req({ host: "evil.example:5173" }), opts).ok, true);
  assert.equal(checkApiRequest(req({ ...lan, headers: { origin: "http://192.0.2.10:5173" } }), opts).ok, true);
  assert.equal(checkApiRequest(req({ ...lan, headers: { origin: "http://evil.example" } }), opts).code, "FORBIDDEN_ORIGIN");
  assert.equal(checkApiRequest(req({ ...lan, headers: { "sec-fetch-site": "cross-site" } }), opts).code, "FORBIDDEN_ORIGIN");
  assert.equal(checkApiRequest(req({ ...lan, headers: { "x-ait-token": "" } }), opts).code, "FORBIDDEN");
  assert.equal(checkApiRequest(req({ host: "" }), opts).code, "FORBIDDEN_HOST");
});

test("dev origin is opt-in and loopback-only", () => {
  const devHosts = parseDevOrigin("http://127.0.0.1:5174");
  const viaVite = req({ host: "127.0.0.1:5174", headers: { origin: "http://127.0.0.1:5174" } });
  assert.equal(checkApiRequest(viaVite, { token: TOKEN }).code, "FORBIDDEN_HOST");
  assert.equal(checkApiRequest(viaVite, { token: TOKEN, devHosts }).ok, true);
  assert.equal(parseDevOrigin(null), null);
  assert.throws(() => parseDevOrigin("http://evil.example:5174"));
  assert.throws(() => parseDevOrigin("https://127.0.0.1:5174"));
  assert.throws(() => parseDevOrigin("not a url"));
});
