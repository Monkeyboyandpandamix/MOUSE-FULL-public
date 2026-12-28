/**
 * Ends the client session when the server no longer accepts its token.
 *
 * Sessions expire on the server (and can be revoked by an admin or a logout
 * elsewhere), but the client only checked at page load. A GCS left open kept a
 * logged-in UI while telemetry stopped and every command failed with
 * "Authentication required". Now the first 401 for the stored token clears the
 * session, which sends the operator back to the login screen.
 */
import { toast } from "sonner";
import { clearStoredSession, readStoredSessionToken } from "./clientState";

const SESSION_HEADER = "X-Session-Token";

/** 401s from these paths are about another credential (a password, a device key, an admin key), not the session. */
const NON_SESSION_401_PATHS = new Set([
  "/api/auth/login",
  "/api/remote-link/enroll",
  "/api/remote-link/device/rotate",
  "/api/integrations/verify",
]);

function pathOf(url: string): string {
  return url.split(/[?#]/, 1)[0];
}

/** Same-origin relative API path: the only requests that carry the session token. */
export function isApiPath(url: string): boolean {
  return url.startsWith("/api/");
}

/** True when a response means the server refused the session token the request carried. */
export function isSessionRejected(url: string, status: number, sentToken: string | null): boolean {
  return status === 401 && !!sentToken && isApiPath(url) && !NON_SESSION_401_PATHS.has(pathOf(url));
}

/**
 * Clears the session the server refused. Only that session: a request that was
 * in flight across a fresh login must not log the new session out.
 */
export function endRejectedSession(sentToken: string): void {
  if (!sentToken || readStoredSessionToken() !== sentToken) return;
  clearStoredSession();
  toast.error("Your session has expired or was ended. Sign in again.", { id: "session-expired" });
}

function urlOf(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

/**
 * Wraps fetch so relative /api/ requests carry the stored session token, and a
 * 401 for that token ends the session.
 */
export function createSessionFetch(baseFetch: typeof fetch): typeof fetch {
  return async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = urlOf(input);
    const token = readStoredSessionToken();
    // Only same-origin relative API paths get the token, so it never leaves this server.
    if (!token || !isApiPath(url)) return baseFetch(input, init);

    const headers = new Headers(init?.headers || {});
    if (!headers.has(SESSION_HEADER)) headers.set(SESSION_HEADER, token);
    const sentToken = headers.get(SESSION_HEADER);

    const response = await baseFetch(input, { ...init, headers });
    if (sentToken && isSessionRejected(url, response.status, sentToken)) endRejectedSession(sentToken);
    return response;
  };
}

/**
 * Asks the server whether the stored session is still valid, and ends it if not.
 * Used when the live socket reports the session was revoked: the socket message
 * alone is not trusted to log the operator out, and a network error or server
 * restart says nothing about the session.
 */
export async function recheckSession(fetchImpl: typeof fetch = fetch): Promise<void> {
  const token = readStoredSessionToken();
  if (!token) return;
  try {
    const response = await fetchImpl("/api/auth/session", { headers: { [SESSION_HEADER]: token } });
    if (response.status === 401) endRejectedSession(token);
  } catch {
    // Unreachable server: keep the session; the next request checks again.
  }
}
