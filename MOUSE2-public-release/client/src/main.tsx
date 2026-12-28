// RI-SEC9b: keep first, before anything that builds zod schemas.
import "./lib/zodConfig";
import { createRoot } from "react-dom/client";
import App from "./App";
import "./index.css";
import { getFirebaseApp, getFirebaseAnalyticsSafe } from "@/lib/firebase";
import {
  clearStoredSession,
  readStoredSessionToken,
  writeStoredSession,
} from "@/lib/clientState";
import { createSessionFetch } from "@/lib/sessionExpiry";

const SUPPRESSED_PATTERNS = [
  "_leaflet_pos",
  "_leaflet_id",
  "ResizeObserver loop",
  "ResizeObserver loop limit exceeded",
  "Cannot read properties of null (reading '_leaflet_pos')",
  "Cannot read properties of undefined (reading '_leaflet_id')",
  "_getMapPanePos",
];

function isSuppressedError(msg: string): boolean {
  return SUPPRESSED_PATTERNS.some((p) => msg.includes(p));
}

window.onerror = (message, _source, _lineno, _colno, _error) => {
  const msg = String(message);
  if (isSuppressedError(msg)) {
    return true;
  }
  console.error("[runtime.error]", { message: msg, source: _source, line: _lineno, col: _colno, error: _error });
  return false;
};

window.onunhandledrejection = (event: PromiseRejectionEvent) => {
  const msg = String(event.reason?.message || event.reason || "");
  if (isSuppressedError(msg)) {
    event.preventDefault();
    return;
  }
  console.error("[runtime.rejection]", { message: msg, reason: event.reason });
};

window.addEventListener("error", (event) => {
  const msg = String(event.message || event.error?.message || "");
  if (isSuppressedError(msg)) {
    event.stopImmediatePropagation();
    event.preventDefault();
    return;
  }
  console.error("[runtime.error.event]", { message: msg, error: event.error });
}, true);

window.addEventListener("unhandledrejection", (event) => {
  const msg = String(event.reason?.message || event.reason || "");
  if (isSuppressedError(msg)) {
    event.stopImmediatePropagation();
    event.preventDefault();
    return;
  }
  console.error("[runtime.rejection.event]", { message: msg, reason: event.reason });
}, true);

const originalFetch = window.fetch.bind(window);
// Adds the session token to relative /api/ requests, and returns to the login
// screen when the server refuses that token (expired or revoked session).
window.fetch = createSessionFetch(originalFetch);

async function hydrateSessionFromServer() {
  const token = readStoredSessionToken();
  if (!token) {
    clearStoredSession();
    return;
  }

  try {
    const response = await originalFetch("/api/auth/session", {
      method: "GET",
      headers: { "X-Session-Token": token },
    });
    if (response.status === 401 || response.status === 403) {
      throw new Error(`session check failed (${response.status})`);
    }
    if (!response.ok) {
      // Server restarting, proxy 502, field-link blip: the session may still be
      // valid. Keep the stored one rather than logging the operator out mid-flight;
      // the next page load checks it again, and the server still refuses it if not.
      console.warn(`[session] check returned ${response.status}; keeping the stored session`);
      return;
    }
    const data = await response.json();
    if (!data?.success || !data?.user) {
      throw new Error("invalid session response");
    }
    const session = {
      user: {
        id: data.user.id,
        username: data.user.username,
        fullName: data.user.fullName || data.user.username,
        role: data.user.role,
        enabled: data.user.enabled !== false,
        permissions: Array.isArray(data.permissions) ? data.permissions : [],
      },
      isLoggedIn: true,
    };
    writeStoredSession(session);
  } catch (err) {
    // A network error (fetch rejects with TypeError) says nothing about the session.
    if (err instanceof TypeError) {
      console.warn("[session] server unreachable; keeping the stored session", err);
      return;
    }
    clearStoredSession();
  }
}

// Initialize Firebase early so real-time sync features can attach listeners when enabled.
getFirebaseApp();
void getFirebaseAnalyticsSafe();
void hydrateSessionFromServer();

createRoot(document.getElementById("root")!).render(<App />);
