/**
 * SwarmOpsPanel: which vehicles a group command goes to, and the client-side
 * crash-avoidance checks before formation missions are generated.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const { toast, perms, drones } = vi.hoisted(() => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
  perms: { list: ["system_settings"] as string[] },
  drones: { list: [] as any[] },
}));
vi.mock("sonner", () => ({ toast }));
vi.mock("@/hooks/usePermissions", () => ({
  usePermissions: () => ({ hasPermission: (p: string) => perms.list.includes(p), isLoggedIn: true }),
}));
vi.mock("@tanstack/react-query", () => ({ useQuery: () => ({ data: drones.list }) }));

import { SwarmOpsPanel } from "./SwarmOpsPanel";

const fetchMock = vi.fn();
const reply = (status: number, body: unknown) => fetchMock.mockResolvedValueOnce({ ok: status < 400, status, json: async () => body });
const bodyOf = (i: number) => JSON.parse(fetchMock.mock.calls[i][1].body);

beforeEach(() => {
  for (const f of Object.values(toast)) f.mockReset();
  perms.list = ["system_settings"];
  drones.list = [
    { id: "a", name: "Alpha", callsign: "A", connectionString: "udpout:10.0.0.1:14550", status: "online" },
    { id: "b", name: "Bravo", callsign: "B", connectionString: "udpout:10.0.0.2:14550", status: "offline" },
    { id: "c", name: "NoLink", callsign: "C", connectionString: "", status: "online" },
  ];
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  // jsdom has no ResizeObserver; the scroll area showing generated missions uses one.
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.unstubAllGlobals());

describe("SwarmOpsPanel", () => {
  it("is locked without system settings or terminal permission", () => {
    perms.list = ["arm_disarm"];
    render(<SwarmOpsPanel />);
    expect(screen.getByText("Access Restricted")).toBeInTheDocument();
    expect(screen.queryByTestId("button-swarm-arm-all")).toBeNull();
  });

  it("group commands are disabled until a vehicle is selected; drones without a link are not offered", () => {
    render(<SwarmOpsPanel />);
    expect(screen.getByTestId("button-swarm-arm-all")).toBeDisabled();
    expect(screen.queryByTestId("button-swarm-toggle-c")).toBeNull();
  });

  it("Arm All goes only to the selected vehicles, without duplicates", async () => {
    const user = userEvent.setup();
    render(<SwarmOpsPanel />);
    await user.click(screen.getByTestId("button-swarm-select-online"));
    await user.click(screen.getByTestId("button-swarm-advanced-toggle"));
    await user.type(screen.getByTestId("input-swarm-manual-conn"), "udpout:10.0.0.1:14550");
    await user.click(screen.getByTestId("button-swarm-manual-add"));
    reply(200, { success: true, results: [{ connectionString: "udpout:10.0.0.1:14550", success: true }], successCount: 1, total: 1 });
    await user.click(screen.getByTestId("button-swarm-arm-all"));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(fetchMock.mock.calls[0][0]).toBe("/api/mavlink/swarm/action");
    expect(bodyOf(0)).toEqual({ connectionStrings: ["udpout:10.0.0.1:14550"], action: "arm" });
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Swarm arm complete (1/1)"));
  });

  it("set mode sends the typed mode; a refusal is reported and per-vehicle results shown", async () => {
    const user = userEvent.setup();
    render(<SwarmOpsPanel />);
    await user.click(screen.getByTestId("button-swarm-select-all"));
    await user.clear(screen.getByTestId("input-swarm-mode"));
    await user.type(screen.getByTestId("input-swarm-mode"), "rtl");
    reply(409, { success: false, error: "Command lease held by bob" });
    await user.click(screen.getByTestId("button-swarm-mode-all"));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Command lease held by bob"));
    expect(bodyOf(0)).toMatchObject({ action: "set_mode", mode: "RTL", connectionStrings: ["udpout:10.0.0.1:14550", "udpout:10.0.0.2:14550"] });

    reply(207, { success: false, error: "1 vehicle refused", results: [{ connectionString: "udpout:10.0.0.2:14550", success: false, error: "DENIED" }] });
    await user.click(screen.getByTestId("button-swarm-sync-run"));
    await waitFor(() => expect(screen.getByTestId("row-swarm-result-0").textContent).toContain("DENIED"));
    expect(fetchMock.mock.calls[1][0]).toBe("/api/mavlink/swarm/sync-action");
    expect(bodyOf(1)).toMatchObject({ action: "set_mode", mode: "RTL", staggerMs: 300 });
  });

  it("a formation tighter than the minimum spacing is refused before any request", async () => {
    const user = userEvent.setup();
    render(<SwarmOpsPanel />);
    await user.click(screen.getByTestId("button-swarm-select-all"));
    await user.type(screen.getByTestId("input-swarm-origin-lat"), "29.7");
    await user.type(screen.getByTestId("input-swarm-origin-lng"), "-95.4");
    await user.clear(screen.getByTestId("input-swarm-spacing"));
    await user.type(screen.getByTestId("input-swarm-spacing"), "5");
    await user.click(screen.getByTestId("button-swarm-build-plan"));
    expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/below minimum/));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("missions are not generated when the planned slots are closer than the minimum", async () => {
    const user = userEvent.setup();
    render(<SwarmOpsPanel />);
    await user.click(screen.getByTestId("button-swarm-select-all"));
    await user.type(screen.getByTestId("input-swarm-origin-lat"), "29.7");
    await user.type(screen.getByTestId("input-swarm-origin-lng"), "-95.4");
    // The server returns slots only 3 m apart (e.g. a bug or a changed planner).
    reply(200, { success: true, formation: "line", slots: [
      { idx: 0, lat: 29.7, lng: -95.4, offsetNorthM: 0, offsetEastM: 0 },
      { idx: 1, lat: 29.7, lng: -95.39997, offsetNorthM: 0, offsetEastM: 3 },
    ] });
    await user.click(screen.getByTestId("button-swarm-build-plan"));
    await waitFor(() => expect(screen.getByTestId("row-swarm-slot-1")).toBeInTheDocument());
    expect(bodyOf(0)).toMatchObject({ formation: "line", count: 2, spacingMeters: 10, originLat: 29.7, originLng: -95.4 });
    expect(screen.getByTestId("button-swarm-generate-missions")).toBeDisabled();
    await user.click(screen.getByTestId("button-swarm-generate-missions"));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("changing the roster discards the plan, so stale slots cannot be paired with other drones", async () => {
    const user = userEvent.setup();
    render(<SwarmOpsPanel />);
    await user.click(screen.getByTestId("button-swarm-select-all"));
    await user.type(screen.getByTestId("input-swarm-origin-lat"), "29.7");
    await user.type(screen.getByTestId("input-swarm-origin-lng"), "-95.4");
    reply(200, { success: true, formation: "line", slots: [
      { idx: 0, lat: 29.7, lng: -95.4, offsetNorthM: 0, offsetEastM: 0 },
      { idx: 1, lat: 29.7, lng: -95.3999, offsetNorthM: 0, offsetEastM: 10 },
    ] });
    await user.click(screen.getByTestId("button-swarm-build-plan"));
    await waitFor(() => expect(screen.getByTestId("row-swarm-slot-1")).toBeInTheDocument());
    reply(200, { success: true, count: 2, missions: [{ vehicle: "a" }, { vehicle: "b" }] });
    await user.click(screen.getByTestId("button-swarm-generate-missions"));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Generated 2 formation missions"));
    const slots = bodyOf(1).slots;
    expect(slots.map((s: any) => s.connectionString)).toEqual(["udpout:10.0.0.1:14550", "udpout:10.0.0.2:14550"]);

    await user.click(screen.getByTestId("button-swarm-toggle-b"));
    expect(screen.queryByTestId("row-swarm-slot-1")).toBeNull();
  });
});
