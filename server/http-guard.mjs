/**
 * http-guard.mjs — request-level gate for every /api/* call.
 *
 * Threat model: a hostile page in the same browser (CSRF) or a DNS-rebinding
 * host name pointing at 127.0.0.1. Defenses, all required:
 *   1. Host must be 127.0.0.1:<port> / localhost:<port> of this server (or of
 *      the explicitly allowed dev origin) — defeats DNS rebinding. When the
 *      server binds 0.0.0.0 (allowAnyHost), the Host allowlist is dropped and
 *      Origin must instead match the request's Host; token + same-site checks
 *      below still apply.
 *   2. Origin, when present, must be one of those same hosts; Sec-Fetch-Site,
 *      when present, must be same-origin/none.
 *   3. The token is accepted ONLY from the x-ait-token header (never the
 *      query string) and compared in constant time. A custom header forces a
 *      CORS preflight that this server never answers, so cross-site pages
 *      cannot send it.
 *   4. Mutating methods must carry Content-Type: application/json (blocks
 *      "simple" text/plain form posts).
 */
import crypto from "node:crypto";

const LOOPBACK_NAMES = ["127.0.0.1", "localhost"];

function hostsForPort(port) {
  return LOOPBACK_NAMES.map((n) => `${n}:${port}`);
}

/**
 * @param {string|null|undefined} devOrigin e.g. "http://127.0.0.1:5174"
 * @returns {Set<string>|null} extra allowed "host:port" entries
 */
export function parseDevOrigin(devOrigin) {
  if (!devOrigin) return null;
  let u;
  try {
    u = new URL(devOrigin);
  } catch {
    throw new Error(`AIT_WEB_DEV_ORIGIN is not a valid URL: ${devOrigin}`);
  }
  if (u.protocol !== "http:" || !LOOPBACK_NAMES.includes(u.hostname) || !u.port) {
    throw new Error("AIT_WEB_DEV_ORIGIN must be http://127.0.0.1:<port> or http://localhost:<port>");
  }
  return new Set(hostsForPort(u.port));
}

export function tokenMatches(provided, expected) {
  if (typeof provided !== "string" || typeof expected !== "string" || !expected) return false;
  const a = Buffer.from(provided, "utf-8");
  const b = Buffer.from(expected, "utf-8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * @param {import("node:http").IncomingMessage} req
 * @param {{token: string, devHosts?: Set<string>|null, allowAnyHost?: boolean}} opts
 * @returns {{ok: true} | {ok: false, status: number, code: string, error: string}}
 */
export function checkApiRequest(req, { token, devHosts = null, allowAnyHost = false }) {
  const allowed = new Set(hostsForPort(req.socket?.localPort));
  if (devHosts) for (const h of devHosts) allowed.add(h);

  const host = String(req.headers.host ?? "").toLowerCase();
  if (allowAnyHost ? !host : !allowed.has(host)) {
    return { ok: false, status: 403, code: "FORBIDDEN_HOST", error: `Forbidden: unexpected Host ${host || "(none)"}` };
  }

  const origin = req.headers.origin;
  if (origin !== undefined) {
    let originHost = null;
    try {
      const u = new URL(String(origin));
      if (u.protocol === "http:") originHost = u.host.toLowerCase();
    } catch {
      originHost = null;
    }
    if (!originHost || !(allowAnyHost ? originHost === host : allowed.has(originHost))) {
      return { ok: false, status: 403, code: "FORBIDDEN_ORIGIN", error: "Forbidden: cross-origin request" };
    }
  }
  const site = req.headers["sec-fetch-site"];
  if (site !== undefined && site !== "same-origin" && site !== "none") {
    return { ok: false, status: 403, code: "FORBIDDEN_ORIGIN", error: "Forbidden: cross-site request" };
  }

  if (!tokenMatches(req.headers["x-ait-token"], token)) {
    return { ok: false, status: 403, code: "FORBIDDEN", error: "Forbidden: missing or invalid token" };
  }

  const method = req.method ?? "GET";
  if (method !== "GET" && method !== "HEAD") {
    const ct = String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
    if (ct !== "application/json") {
      return { ok: false, status: 415, code: "UNSUPPORTED_MEDIA_TYPE", error: "Content-Type must be application/json" };
    }
  }
  return { ok: true };
}
