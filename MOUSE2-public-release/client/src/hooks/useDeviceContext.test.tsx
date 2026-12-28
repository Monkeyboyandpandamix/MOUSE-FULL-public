import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { useDeviceContext } from "./useDeviceContext";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

let loggedIn = false;
const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
  const url = String(input);
  if (url === "/api/runtime-config") return loggedIn ? json({ isOnboard: true }) : json({ error: "Authentication required" }, 401);
  return json({});
});

beforeEach(() => {
  loggedIn = false;
  localStorage.clear();
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => vi.unstubAllGlobals());

const runtimeConfigCalls = () => fetchMock.mock.calls.filter(([u]) => String(u) === "/api/runtime-config").length;

describe("useDeviceContext runtime config", () => {
  it("fetches the runtime config again after login (the first try, before login, gets a 401)", async () => {
    const { result } = renderHook(() => useDeviceContext());
    await waitFor(() => expect(result.current.runtimeConfigLoaded).toBe(true));
    expect(result.current.isOnboard).toBe(false);

    loggedIn = true;
    act(() => { window.dispatchEvent(new CustomEvent("session-change", { detail: { isLoggedIn: true } })); });
    await waitFor(() => expect(result.current.isOnboard).toBe(true));
    expect(result.current.runtimeConfigLoaded).toBe(true);
    expect(result.current.environment).toBe("drone_onboard");
    expect(runtimeConfigCalls()).toBe(2);
  });

  it("does not fetch again once it has the config", async () => {
    loggedIn = true;
    const { result } = renderHook(() => useDeviceContext());
    await waitFor(() => expect(result.current.isOnboard).toBe(true));
    act(() => { window.dispatchEvent(new CustomEvent("session-change", { detail: { isLoggedIn: true } })); });
    await act(async () => {});
    expect(runtimeConfigCalls()).toBe(1);
  });
});
