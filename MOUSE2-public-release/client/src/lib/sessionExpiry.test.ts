import { beforeEach, describe, expect, it, vi } from "vitest";

const { toast } = vi.hoisted(() => ({ toast: { error: vi.fn() } }));
vi.mock("sonner", () => ({ toast }));

import { createSessionFetch, isSessionRejected, recheckSession } from "./sessionExpiry";
import { readStoredSession, readStoredSessionToken, writeStoredSession, writeStoredSessionToken } from "./clientState";

const user = { id: "u1", username: "op", fullName: "Op", role: "operator", enabled: true };
const reply = (status: number) => new Response("{}", { status, headers: { "content-type": "application/json" } });
const base = vi.fn<typeof fetch>();
const sessionFetch = createSessionFetch(base);
const sentHeaders = (i = 0) => new Headers((base.mock.calls[i][1] as RequestInit | undefined)?.headers);

function logIn(token = "tok-1") {
  writeStoredSessionToken(token);
  writeStoredSession({ user, isLoggedIn: true });
}

beforeEach(() => {
  localStorage.clear();
  base.mockReset();
  toast.error.mockReset();
});

describe("session fetch", () => {
  it("adds the stored token to relative /api/ requests only", async () => {
    logIn();
    base.mockResolvedValue(reply(200));
    await sessionFetch("/api/drones");
    await sessionFetch("https://tiles.example.com/1/2/3.png");
    expect(sentHeaders(0).get("X-Session-Token")).toBe("tok-1");
    expect(base.mock.calls[1][1]).toBeUndefined();
  });

  it("a 401 for the stored token logs out once and says why", async () => {
    logIn();
    base.mockResolvedValue(reply(401));
    const res = await sessionFetch("/api/missions");
    expect(res.status).toBe(401); // the caller still sees its own failure
    expect(readStoredSession().isLoggedIn).toBe(false);
    expect(readStoredSessionToken()).toBeNull();
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.error.mock.calls[0][1]).toEqual({ id: "session-expired" });
  });

  it("a wrong password on the login route is not a session expiry", async () => {
    logIn();
    base.mockResolvedValue(reply(401));
    await sessionFetch("/api/auth/login", { method: "POST" });
    await sessionFetch("/api/remote-link/device/rotate?x=1", { method: "POST" });
    expect(readStoredSession().isLoggedIn).toBe(true);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("403 and server errors keep the session", async () => {
    logIn();
    base.mockResolvedValueOnce(reply(403)).mockResolvedValueOnce(reply(500));
    await sessionFetch("/api/settings/connection");
    await sessionFetch("/api/drones");
    expect(readStoredSession().isLoggedIn).toBe(true);
  });

  it("a late 401 for an old token does not log out a fresh login", async () => {
    logIn("old");
    let answer: (r: Response) => void = () => {};
    base.mockReturnValueOnce(new Promise<Response>((r) => { answer = r; }));
    const pending = sessionFetch("/api/drones");
    logIn("new");
    answer(reply(401));
    await pending;
    expect(readStoredSessionToken()).toBe("new");
    expect(readStoredSession().isLoggedIn).toBe(true);
  });

  it("without a token nothing is added and a 401 changes nothing", async () => {
    base.mockResolvedValue(reply(401));
    await sessionFetch("/api/runtime-config");
    expect(base.mock.calls[0][1]).toBeUndefined();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("isSessionRejected needs a 401, a sent token and an API path", () => {
    expect(isSessionRejected("/api/x", 401, "t")).toBe(true);
    expect(isSessionRejected("/api/x", 401, null)).toBe(false);
    expect(isSessionRejected("/api/x", 403, "t")).toBe(false);
    expect(isSessionRejected("/other", 401, "t")).toBe(false);
  });
});

describe("recheckSession (socket said the session was revoked)", () => {
  it("logs out when the server refuses the session", async () => {
    logIn();
    const check = vi.fn<typeof fetch>().mockResolvedValue(reply(401));
    await recheckSession(check);
    expect(check.mock.calls[0][0]).toBe("/api/auth/session");
    expect(readStoredSession().isLoggedIn).toBe(false);
  });

  it("keeps the session when the server accepts it or cannot be reached", async () => {
    logIn();
    await recheckSession(vi.fn<typeof fetch>().mockResolvedValue(reply(200)));
    await recheckSession(vi.fn<typeof fetch>().mockRejectedValue(new TypeError("Failed to fetch")));
    await recheckSession(vi.fn<typeof fetch>().mockResolvedValue(reply(502)));
    expect(readStoredSession().isLoggedIn).toBe(true);
  });
});
