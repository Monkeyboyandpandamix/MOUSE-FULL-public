import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const { toast, perms, api } = vi.hoisted(() => ({
  toast: Object.assign(vi.fn(), {
    success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn(), loading: vi.fn(() => "t"), dismiss: vi.fn(),
  }),
  perms: { list: ["mission_planning"] as string[] },
  api: {
    createWaypoint: vi.fn(async (w: unknown) => ({ id: "new", ...(w as object) })),
  },
}));
vi.mock("sonner", () => ({ toast }));
vi.mock("@/hooks/usePermissions", () => ({
  usePermissions: () => ({ hasPermission: (p: string) => perms.list.includes(p), isLoggedIn: true, getRole: () => "operator" }),
}));
vi.mock("@/hooks/useNoFlyZones", () => ({ useNoFlyZones: () => [] }));
vi.mock("@/contexts/AppStateContext", () => ({ useAppState: () => ({ selectedDrone: null }) }));
vi.mock("@/components/shared/FcConnectionBadge", () => ({ FcConnectionBadge: () => null, useFcConnectionString: () => "" }));
vi.mock("@/components/map/MissionMap", () => ({ MissionMap: () => null }));
vi.mock("@/lib/api", () => ({
  missionsApi: { create: vi.fn(), update: vi.fn(), delete: vi.fn() },
  waypointsApi: { create: api.createWaypoint, update: vi.fn(async () => ({})), delete: vi.fn() },
}));

import { MissionPlanningPanel } from "./MissionPlanningPanel";
import { axeViolations } from "@/test/axe";

const MISSION = { id: "m1", name: "Survey A", description: "test", status: "planning", homeLatitude: 29.7, homeLongitude: -95.4, homeAltitude: 0 };

function renderPanel() {
  const client = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        queryFn: async ({ queryKey }) => (queryKey.length === 1 ? [MISSION] : []),
      },
    },
  });
  return render(
    <QueryClientProvider client={client}>
      <MissionPlanningPanel />
    </QueryClientProvider>,
  );
}

async function selectMission(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByText("Survey A"));
  await user.click(await screen.findByRole("tab", { name: "Coords" }));
}

async function addAt(user: ReturnType<typeof userEvent.setup>, alt: string) {
  const altInput = screen.getAllByLabelText("Altitude (m)")[0];
  await user.clear(altInput);
  if (alt) await user.type(altInput, alt);
  await user.type(screen.getByLabelText("Latitude"), "29.71");
  await user.type(screen.getByLabelText("Longitude"), "-95.41");
  await user.click(screen.getByRole("button", { name: /^Add Waypoint$/ }));
}

async function chooseAction(user: ReturnType<typeof userEvent.setup>, label: RegExp) {
  await user.click(screen.getByLabelText("Action at Waypoint"));
  await user.click(await screen.findByRole("option", { name: label }));
}

beforeAll(() => {
  // Radix Select uses pointer capture and scrollIntoView, which jsdom lacks.
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.releasePointerCapture ??= () => {};
  Element.prototype.scrollIntoView ??= () => {};
  // Radix ScrollArea measures with ResizeObserver.
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
});

beforeEach(() => {
  perms.list = ["mission_planning"];
  api.createWaypoint.mockClear();
  for (const f of [toast.error, toast.success, toast.warning, toast.loading, toast.dismiss]) f.mockClear();
  localStorage.clear();
  // Restricted-airspace lookups: reachable, no zones.
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({ zones: [] }) })));
});

describe("MissionPlanningPanel", () => {
  it("shows no planner without the mission_planning permission", () => {
    perms.list = [];
    renderPanel();
    expect(screen.getByText("Access Restricted")).toBeInTheDocument();
  });

  it("adds a waypoint at exactly the altitude typed, including 0 m", async () => {
    const user = userEvent.setup();
    renderPanel();
    await selectMission(user);
    await addAt(user, "0");
    await waitFor(() => expect(api.createWaypoint).toHaveBeenCalledTimes(1));
    expect(api.createWaypoint.mock.calls[0][0]).toMatchObject({ missionId: "m1", altitude: 0, latitude: 29.71, longitude: -95.41 });
  });

  it("closes the 'Adding waypoint…' spinner when the waypoint is added, and when saving it fails", async () => {
    const user = userEvent.setup();
    renderPanel();
    await selectMission(user);
    await addAt(user, "30");
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Waypoint added"));
    expect(toast.loading).toHaveBeenCalledTimes(1);
    expect(toast.dismiss).toHaveBeenCalledWith("t");

    toast.dismiss.mockClear();
    api.createWaypoint.mockRejectedValueOnce(new Error("offline"));
    await addAt(user, "30");
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Failed to add waypoint"));
    expect(toast.dismiss).toHaveBeenCalledWith("t");
  });

  it("refuses a blank or invalid altitude instead of substituting 50 m", async () => {
    const user = userEvent.setup();
    renderPanel();
    await selectMission(user);
    await addAt(user, "");
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/Altitude/)));
    expect(api.createWaypoint).not.toHaveBeenCalled();
  });

  it("refuses a hover waypoint whose hover time was cleared", async () => {
    const user = userEvent.setup();
    renderPanel();
    await selectMission(user);
    await chooseAction(user, /hover/i);
    await user.clear(screen.getByLabelText("Hover Time (seconds)"));
    await addAt(user, "30");
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/Hover time/)));
    expect(api.createWaypoint).not.toHaveBeenCalled();
  });

  it("saves numeric action parameters for a valid hover waypoint", async () => {
    const user = userEvent.setup();
    renderPanel();
    await selectMission(user);
    await chooseAction(user, /hover/i);
    const hover = screen.getByLabelText("Hover Time (seconds)");
    await user.clear(hover);
    await user.type(hover, "12");
    await addAt(user, "30");
    await waitFor(() => expect(api.createWaypoint).toHaveBeenCalledTimes(1));
    expect(api.createWaypoint.mock.calls[0][0]).toMatchObject({
      action: "hover",
      altitude: 30,
      actionParams: { hoverTime: 12, altitudeFrame: "relative" },
    });
  });

  it("has no axe (WCAG A/AA) violations with a mission selected", async () => {
    const user = userEvent.setup();
    const { container } = renderPanel();
    await selectMission(user);
    expect(await axeViolations(container)).toEqual([]);
  });
});
