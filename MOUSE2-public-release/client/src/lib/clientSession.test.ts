import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  SESSION_STORAGE_KEY,
  clearStoredSession,
  readStoredSelectedDrone,
  readStoredSession,
  readStoredSessionToken,
  writeStoredSession,
  writeStoredSessionToken,
} from "./clientState";

const events: Array<[string, unknown]> = [];
const record = (name: string) => (e: Event) => events.push([name, (e as CustomEvent).detail]);
const onChange = record("session-change");
const onUpdated = record("session-updated");

beforeEach(() => {
  localStorage.clear();
  events.length = 0;
  window.addEventListener("session-change", onChange);
  window.addEventListener("session-updated", onUpdated);
});
afterEach(() => {
  window.removeEventListener("session-change", onChange);
  window.removeEventListener("session-updated", onUpdated);
});

describe("stored session", () => {
  const session = { user: { id: "u1", username: "op", fullName: "Op", role: "operator", enabled: true }, isLoggedIn: true };

  it("is logged out when nothing, garbage, or a non-true isLoggedIn is stored", () => {
    expect(readStoredSession()).toEqual({ user: null, isLoggedIn: false });
    localStorage.setItem(SESSION_STORAGE_KEY, "{not json");
    expect(readStoredSession()).toEqual({ user: null, isLoggedIn: false });
    localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify({ user: session.user, isLoggedIn: "yes" }));
    expect(readStoredSession()).toEqual({ user: session.user, isLoggedIn: false });
  });

  it("write announces the session; clear removes it and the token and announces logout", () => {
    writeStoredSession(session);
    writeStoredSessionToken("tok");
    expect(readStoredSession()).toEqual(session);
    expect(readStoredSessionToken()).toBe("tok");
    clearStoredSession();
    expect(readStoredSession().isLoggedIn).toBe(false);
    expect(readStoredSessionToken()).toBeNull();
    expect(events).toEqual([
      ["session-change", session],
      ["session-updated", session],
      ["session-change", { user: null, isLoggedIn: false }],
      ["session-updated", { user: null, isLoggedIn: false }],
    ]);
  });

  it("a corrupt selected drone reads as none", () => {
    localStorage.setItem("mouse_selected_drone", "{oops");
    expect(readStoredSelectedDrone()).toBeNull();
  });
});
