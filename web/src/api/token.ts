/** The single source of the API access token.
 *
 * The startup URL carries ?token=… once: it is moved into sessionStorage
 * (scoped to this tab, gone when it closes) and immediately removed from the
 * address bar / history so it does not leak via bookmarks, screenshots or
 * Referer. A new tab needs the startup URL again — acceptable for a local
 * single-user tool. The server accepts the token only as the x-ait-token
 * header. */

const KEY = "ait-web-token";

function init(): string {
  const url = new URL(window.location.href);
  const fromUrl = url.searchParams.get("token");
  if (fromUrl) {
    sessionStorage.setItem(KEY, fromUrl);
    url.searchParams.delete("token");
    window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
  }
  // pre-GA builds persisted the token in localStorage — drop it
  localStorage.removeItem(KEY);
  return sessionStorage.getItem(KEY) ?? "";
}

const TOKEN = init();

export const getToken = (): string => TOKEN;

export const hasToken = (): boolean => TOKEN.length > 0;

export function authHeaders(): Record<string, string> {
  return { "content-type": "application/json", "x-ait-token": TOKEN };
}
