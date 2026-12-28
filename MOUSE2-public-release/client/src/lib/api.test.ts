import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiFetch, commandsApi, dronesApi, flightSessionsApi, missionsApi, operatorPreferencesApi, waypointsApi } from "./api";

const fetchMock = vi.fn();
const ok = (body: unknown = {}) => fetchMock.mockResolvedValueOnce({ ok: true, status: 200, statusText: "OK", json: async () => body });

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  localStorage.clear();
});
afterEach(() => vi.unstubAllGlobals());

describe("apiFetch", () => {
  it("sends the stored session token and JSON content type, with credentials", async () => {
    localStorage.setItem("mouse_gcs_session_token", "tok-123");
    ok({ a: 1 });
    expect(await apiFetch("/api/x", { method: "POST", body: JSON.stringify({ b: 2 }) })).toEqual({ a: 1 });
    const [, init] = fetchMock.mock.calls[0];
    expect(init.headers).toMatchObject({ "X-Session-Token": "tok-123", "Content-Type": "application/json" });
    expect(init.credentials).toBe("include");
  });

  it("sends no token header when logged out and none for a GET body", async () => {
    ok([]);
    await apiFetch("/api/drones");
    const [, init] = fetchMock.mock.calls[0];
    expect(init.headers["X-Session-Token"]).toBeUndefined();
    expect(init.headers["Content-Type"]).toBeUndefined();
  });

  it("throws the server's error message, or the status when there is none", async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 403, statusText: "Forbidden", json: async () => ({ error: "Missing permission: flight_control" }) });
    await expect(apiFetch("/api/x")).rejects.toThrow("Missing permission: flight_control");
    fetchMock.mockResolvedValueOnce({ ok: false, status: 502, statusText: "Bad Gateway", json: async () => { throw new Error("not json"); } });
    await expect(apiFetch("/api/x")).rejects.toThrow("502: Bad Gateway");
  });
});

describe("typed clients", () => {
  const call = (i = 0) => ({ url: fetchMock.mock.calls[i][0], init: fetchMock.mock.calls[i][1] });

  it("command lease and dispatch", async () => {
    ok({ lease: null, hasLease: true });
    await commandsApi.getLease("tcp:127.0.0.1:5760");
    expect(call().url).toBe("/api/commands/lease?connectionString=tcp%3A127.0.0.1%3A5760");
    ok({ success: true });
    await commandsApi.dispatch({ commandType: "rtl", requireConnection: true });
    expect(call(1)).toMatchObject({ url: "/api/commands/dispatch", init: { method: "POST" } });
    expect(JSON.parse(call(1).init.body)).toEqual({ commandType: "rtl", requireConnection: true });
  });

  it("missions: execute, stop and run status", async () => {
    for (let i = 0; i < 9; i++) ok({ success: true });
    await missionsApi.list();
    await missionsApi.get("m1");
    await missionsApi.create({ name: "a" });
    await missionsApi.update("m1", { name: "b" });
    await missionsApi.delete("m1");
    await missionsApi.execute("m1", { connectionString: "tcp:127.0.0.1:5760", armBeforeStart: false });
    await missionsApi.execute("m2");
    await missionsApi.stopRun("r1");
    await missionsApi.getRun("r1");
    const urls = fetchMock.mock.calls.map((c) => `${c[1]?.method ?? "GET"} ${c[0]}`);
    expect(urls).toEqual([
      "GET /api/missions", "GET /api/missions/m1", "POST /api/missions", "PATCH /api/missions/m1", "DELETE /api/missions/m1",
      "POST /api/missions/m1/execute", "POST /api/missions/m2/execute", "POST /api/missions/runs/r1/stop", "GET /api/missions/runs/r1",
    ]);
    expect(JSON.parse(fetchMock.mock.calls[5][1].body)).toEqual({ connectionString: "tcp:127.0.0.1:5760", armBeforeStart: false });
    expect(JSON.parse(fetchMock.mock.calls[6][1].body)).toEqual({});
  });

  it("waypoints, drones, preferences and flight sessions use the documented routes", async () => {
    for (let i = 0; i < 20; i++) ok({ success: true });
    await waypointsApi.list("m1");
    await waypointsApi.create({});
    await waypointsApi.update("w1", {});
    await waypointsApi.delete("w1");
    await dronesApi.list();
    await dronesApi.get("d1");
    await dronesApi.create({});
    await dronesApi.update("d1", {});
    await dronesApi.delete("d1");
    await operatorPreferencesApi.get();
    await operatorPreferencesApi.update({ selectedDroneId: "d1" });
    await flightSessionsApi.list();
    await flightSessionsApi.getActive("d 1");
    await flightSessionsApi.getLogs("s1");
    await flightSessionsApi.start("d1");
    await flightSessionsApi.end({ sessionId: "s1", droneId: "d1" });
    await flightSessionsApi.update("s1", { x: 1 });
    await flightSessionsApi.delete("s1");
    const urls = fetchMock.mock.calls.map((c) => `${c[1]?.method ?? "GET"} ${c[0]}`);
    expect(urls).toEqual([
      "GET /api/missions/m1/waypoints", "POST /api/waypoints", "PATCH /api/waypoints/w1", "DELETE /api/waypoints/w1",
      "GET /api/drones", "GET /api/drones/d1", "POST /api/drones", "PATCH /api/drones/d1", "DELETE /api/drones/d1",
      "GET /api/operator/preferences", "PATCH /api/operator/preferences",
      "GET /api/flight-sessions", "GET /api/flight-sessions/active?droneId=d%201", "GET /api/flight-sessions/s1/logs",
      "POST /api/flight-sessions/start", "POST /api/flight-sessions/end", "PATCH /api/flight-sessions/s1", "DELETE /api/flight-sessions/s1",
    ]);
  });
});
