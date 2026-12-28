import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const { toast } = vi.hoisted(() => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() }),
}));
vi.mock("sonner", () => ({ toast }));
vi.mock("@/hooks/usePermissions", () => ({
  usePermissions: () => ({ hasPermission: (p: string) => p === "mission_planning", isLoggedIn: true, getRole: () => "operator" }),
}));
vi.mock("@/contexts/AppStateContext", () => ({ useAppState: () => ({ selectedDrone: null }) }));

import { FlightPathOptimizerPanel } from "./FlightPathOptimizerPanel";
import { getQueryFn } from "@/lib/queryClient";
import { installRadixShims } from "@/test/radixShims";

beforeAll(installRadixShims);

// The "server": one mission, two waypoints below the 30 m terrain-clearance floor.
type Wp = { id: string; missionId: string; order: number; latitude: number; longitude: number; altitude: number; action: string | null };
let serverWaypoints: Wp[] = [];
let refusePatchFor = new Set<string>();

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}
const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  const method = init?.method || "GET";
  if (url === "/api/missions") return json([{ id: "m1", name: "Survey A" }]);
  if (url === "/api/missions/m1/waypoints") return json(serverWaypoints.map((w) => ({ ...w })));
  const patch = url.match(/^\/api\/waypoints\/([^/]+)$/);
  if (patch && method === "PATCH") {
    const id = patch[1];
    if (refusePatchFor.has(id)) return json({ success: false, error: "Insufficient permissions: mission_planning required" }, 403);
    const wp = serverWaypoints.find((w) => w.id === id);
    if (!wp) return json({ error: "Waypoint not found" }, 404);
    Object.assign(wp, JSON.parse(String(init?.body)));
    return json(wp);
  }
  return json({}, 404);
});
const patchCalls = () => fetchMock.mock.calls.filter(([, i]) => i?.method === "PATCH");
const waypointReads = () => fetchMock.mock.calls.filter(([u]) => String(u) === "/api/missions/m1/waypoints").length;
const lastError = () => String(toast.error.mock.calls[toast.error.mock.calls.length - 1]?.[0]);

async function renderAndAnalyze() {
  const user = userEvent.setup();
  const client = new QueryClient({ defaultOptions: { queries: { queryFn: getQueryFn({ on401: "throw" }), retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <FlightPathOptimizerPanel />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(waypointReads()).toBeGreaterThan(0));
  // The panel picks the mission once its waypoints are loaded; the placeholder goes away then.
  await waitFor(() => expect(screen.queryByText("Choose a mission...")).toBeNull());
  await analyze(user);
  return user;
}

async function analyze(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole("button", { name: /Analyze & Optimize/ }));
  await screen.findByText("Optimization Results", {}, { timeout: 8000 });
}

beforeEach(() => {
  serverWaypoints = [
    { id: "w1", missionId: "m1", order: 1, latitude: 29.7, longitude: -95.4, altitude: 20, action: null },
    { id: "w2", missionId: "m1", order: 2, latitude: 29.701, longitude: -95.401, altitude: 25, action: null },
  ];
  refusePatchFor = new Set();
  localStorage.clear();
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
  [toast, toast.success, toast.error, toast.info, toast.warning].forEach((f) => f.mockReset());
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("FlightPathOptimizerPanel apply", () => {
  it("reports a refused waypoint update, says the mission is partially changed, and reloads it", async () => {
    refusePatchFor = new Set(["w2"]);
    const user = await renderAndAnalyze();
    expect(screen.getByText(/2 waypoint\(s\) below 30m/)).toBeInTheDocument();

    await user.click(screen.getByTestId("button-apply-terrain-clearance"));
    const readsBefore = waypointReads();
    await user.click(screen.getByRole("button", { name: /Apply to Mission/ }));

    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    const message = lastError();
    expect(message).toMatch(/Could not update waypoint 2: Insufficient permissions/);
    expect(message).toMatch(/1 of 2 waypoint changes were saved/);
    expect(message).toMatch(/partially changed/);
    expect(toast.success).not.toHaveBeenCalledWith(expect.stringMatching(/^Applied|applied .*successfully/i));
    expect(patchCalls().map(([u]) => String(u))).toEqual(["/api/waypoints/w1", "/api/waypoints/w2"]);
    // The mission was read back from the server after the failure.
    expect(waypointReads()).toBeGreaterThan(readsBefore);

    // A fresh analysis sees the stored state: only waypoint 2 is still low.
    await analyze(user);
    expect(screen.getByText(/1 waypoint\(s\) below 30m/)).toBeInTheDocument();
  }, 30_000);

  it("says nothing changed when the first update is refused", async () => {
    refusePatchFor = new Set(["w1", "w2"]);
    const user = await renderAndAnalyze();
    await user.click(screen.getByTestId("button-apply-terrain-clearance"));
    await user.click(screen.getByRole("button", { name: /Apply to Mission/ }));

    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(lastError()).toMatch(/Could not update waypoint 1: .*No waypoint was changed/);
    expect(patchCalls()).toHaveLength(1);
    expect(serverWaypoints.map((w) => w.altitude)).toEqual([20, 25]);
    // Nothing changed, so the results stay up for a retry.
    expect(screen.getByText("Optimization Results")).toBeInTheDocument();
  }, 30_000);

  it("applies every change and says how many, or says when there is nothing to change", async () => {
    const user = await renderAndAnalyze();

    // Only the advisory "Safe Altitude Mode" is selected: it changes no waypoint.
    await user.click(screen.getByRole("button", { name: /Apply to Mission/ }));
    expect(toast.info).toHaveBeenCalledWith(expect.stringMatching(/change no waypoints; the mission was not modified/));
    expect(patchCalls()).toHaveLength(0);

    await user.click(screen.getByTestId("button-apply-terrain-clearance"));
    await user.click(screen.getByRole("button", { name: /Apply to Mission/ }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Applied 2 waypoint changes to Survey A"));
    expect(serverWaypoints.map((w) => w.altitude)).toEqual([30, 30]);
    expect(toast.error).not.toHaveBeenCalled();
  }, 30_000);
});
