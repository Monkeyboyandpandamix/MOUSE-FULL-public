/**
 * RUN-RESTORE / CMD-LATE in the Mission panel: a run still in progress on this
 * drone's link is picked up after a reload, its progress is shown only as the
 * server reports it, a start the vehicle has not confirmed yet is reported as
 * pending (not as started), and Stop is not offered before a run exists.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const { toast, api } = vi.hoisted(() => ({
  toast: Object.assign(vi.fn(), {
    success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn(), loading: vi.fn(() => "t"), dismiss: vi.fn(),
  }),
  api: {
    listRuns: vi.fn(),
    execute: vi.fn(),
    getRun: vi.fn(),
    stopRun: vi.fn(),
  },
}));
vi.mock("sonner", () => ({ toast }));
vi.mock("@/hooks/usePermissions", () => ({
  usePermissions: () => ({ hasPermission: () => true, isLoggedIn: true, getRole: () => "operator" }),
}));
vi.mock("@/hooks/useNoFlyZones", () => ({ useNoFlyZones: () => [] }));
vi.mock("@/contexts/AppStateContext", () => ({ useAppState: () => ({ selectedDrone: { id: "d1", connectionString: "tcp:10.0.0.5:5760" } }) }));
vi.mock("@/components/shared/FcConnectionBadge", () => ({ FcConnectionBadge: () => null, useFcConnectionString: () => "tcp:10.0.0.5:5760" }));
vi.mock("@/components/map/MissionMap", () => ({ MissionMap: () => null }));
vi.mock("@/lib/api", () => ({
  missionsApi: { create: vi.fn(), update: vi.fn(), delete: vi.fn(), ...api },
  waypointsApi: { create: vi.fn(), update: vi.fn(), delete: vi.fn() },
}));

import { MissionPlanningPanel, missionRunStatusText } from "./MissionPlanningPanel";

const MISSION = { id: "m1", name: "Survey A", description: "", status: "planning", homeLatitude: 29.7, homeLongitude: -95.4, homeAltitude: 0 };
const WAYPOINTS = [
  { id: "w1", missionId: "m1", order: 1, latitude: 29.7, longitude: -95.4, altitude: 30, action: "flythrough" },
  { id: "w2", missionId: "m1", order: 2, latitude: 29.71, longitude: -95.41, altitude: 30, action: "flythrough" },
];

function renderPanel() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, queryFn: async ({ queryKey }) => (queryKey.length === 1 ? [MISSION] : WAYPOINTS) } },
  });
  return render(
    <QueryClientProvider client={client}>
      <MissionPlanningPanel />
    </QueryClientProvider>,
  );
}

beforeAll(() => {
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.releasePointerCapture ??= () => {};
  Element.prototype.scrollIntoView ??= () => {};
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
});

beforeEach(() => {
  for (const f of Object.values(api)) f.mockReset();
  for (const f of [toast.error, toast.success, toast.info, toast.warning]) f.mockClear();
  api.listRuns.mockResolvedValue({ success: true, runs: [] });
  api.getRun.mockResolvedValue({ success: true, run: { id: "r1", missionId: "m1", status: "running" } });
  api.stopRun.mockResolvedValue({ success: true });
});

const runStatus = () => screen.findByTestId("text-mission-run-status");

describe("Mission run status text", () => {
  it("shows progress only for a running run, from the reported item", () => {
    expect(missionRunStatusText({ id: "r", status: "running", currentWaypointIndex: 2, waypointCount: 7 }, "Survey A")).toBe(
      'Mission run "Survey A": running · waypoint 3 of 7',
    );
    expect(missionRunStatusText({ id: "r", status: "running", currentWaypointIndex: null, waypointCount: 7 })).toBe("Mission run: running");
    expect(missionRunStatusText({ id: "r", status: "running", currentWaypointIndex: 9, waypointCount: 7 })).toBe("Mission run: running · waypoint 10");
    expect(missionRunStatusText({ id: "r", status: "starting", currentWaypointIndex: 1, waypointCount: 7 })).toBe(
      "Mission run: starting (waiting for the vehicle to confirm)",
    );
    expect(missionRunStatusText({ id: "r", status: "failed", error: "MISSION_START denied" })).toBe("Mission run: failed · MISSION_START denied");
  });
});

describe("MissionPlanningPanel mission runs", () => {
  it("picks up the active run on this drone's link after a reload and can stop it", async () => {
    api.listRuns.mockResolvedValue({
      success: true,
      runs: [{ id: "r1", missionId: "m1", status: "running", connectionString: "tcp:10.0.0.5:5760", currentWaypointIndex: 0, waypointCount: 2 }],
    });
    const user = userEvent.setup();
    renderPanel();
    expect((await runStatus()).textContent).toBe('Mission run "Survey A": running · waypoint 1 of 2');
    expect(api.listRuns).toHaveBeenCalledWith({ active: true, connectionString: "tcp:10.0.0.5:5760", limit: 1 });
    const stop = await screen.findByTestId("button-stop-mission");
    expect(stop).toBeEnabled();
    await user.click(stop);
    await waitFor(() => expect(api.stopRun).toHaveBeenCalledWith("r1"));
    await waitFor(() => expect(screen.queryByTestId("text-mission-run-status")).toBeNull());
    expect(await screen.findByTestId("button-execute-mission")).toBeInTheDocument();
  });

  it("follows server progress for its run without switching mission or announcing an edit", async () => {
    api.listRuns.mockResolvedValue({ success: true, runs: [{ id: "r1", missionId: "m1", status: "running", waypointCount: 2 }] });
    renderPanel();
    expect((await runStatus()).textContent).toBe('Mission run "Survey A": running');
    act(() => {
      window.dispatchEvent(new CustomEvent("mission-updated", { detail: { runId: "r1", missionId: "m1", status: "running", currentWaypointIndex: 1, waypointCount: 2 } }));
      window.dispatchEvent(new CustomEvent("mission-updated", { detail: { runId: "other", missionId: "m9", status: "running", currentWaypointIndex: 0, waypointCount: 5 } }));
    });
    expect(screen.getByTestId("text-mission-run-status").textContent).toBe('Mission run "Survey A": running · waypoint 2 of 2');
    expect(toast.info).not.toHaveBeenCalledWith("Mission updated from optimizer");
  });

  it("reports a start the vehicle has not confirmed as pending, and offers Stop only once the run exists", async () => {
    let answer!: (v: unknown) => void;
    api.execute.mockReturnValue(new Promise((r) => { answer = r; }));
    const user = userEvent.setup();
    renderPanel();
    await user.click(await screen.findByText("Survey A"));
    const execute = await screen.findByTestId("button-execute-mission");
    await waitFor(() => expect(execute).toBeEnabled());
    await user.click(execute);
    const stop = await screen.findByTestId("button-stop-mission");
    expect(stop).toBeDisabled();
    expect(stop).toHaveTextContent("Starting…");
    expect(api.execute).toHaveBeenCalledWith("m1", expect.objectContaining({ connectionString: "tcp:10.0.0.5:5760", droneId: "d1", armBeforeStart: false }));

    await act(async () => {
      answer({ success: true, pending: true, run: { id: "r2", missionId: "m1", status: "starting" } });
    });
    expect(toast.info).toHaveBeenCalledWith("Mission start sent: Survey A", expect.objectContaining({ description: expect.stringMatching(/has not confirmed the start/) }));
    expect(toast.success).not.toHaveBeenCalled();
    expect((await runStatus()).textContent).toBe('Mission run "Survey A": starting (waiting for the vehicle to confirm)');
    expect(screen.getByTestId("button-stop-mission")).toBeEnabled();
  });

  it("a refused start shows the run's reason and leaves Execute available", async () => {
    api.execute.mockRejectedValue(new Error("PreArm: GPS not healthy"));
    const user = userEvent.setup();
    renderPanel();
    await user.click(await screen.findByText("Survey A"));
    const execute = await screen.findByTestId("button-execute-mission");
    await waitFor(() => expect(execute).toBeEnabled());
    await user.click(execute);
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(JSON.stringify(toast.error.mock.calls)).toMatch(/PreArm: GPS not healthy/);
    expect(await screen.findByTestId("button-execute-mission")).toBeEnabled();
    expect(screen.queryByTestId("text-mission-run-status")).toBeNull();
  });
});
