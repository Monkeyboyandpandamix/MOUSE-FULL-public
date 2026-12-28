import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const { toast, perms, app } = vi.hoisted(() => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() }),
  perms: { list: ["system_settings"] as string[] },
  app: { selectedDrone: { id: "d1", connectionString: "tcp:10.0.0.5:5760" } as { id: string; connectionString: string } | null },
}));
vi.mock("sonner", () => ({ toast }));
vi.mock("@/hooks/usePermissions", () => ({
  usePermissions: () => ({ hasPermission: (p: string) => perms.list.includes(p), isLoggedIn: true, getRole: () => "operator" }),
}));
vi.mock("@/contexts/AppStateContext", () => ({ useAppState: () => ({ selectedDrone: app.selectedDrone }) }));
// Sub-panels have their own tests or are out of scope here; they would add dozens of requests.
vi.mock("@/components/panels/FlightModeMappingPanel", () => ({ FlightModeMappingPanel: () => null }));
vi.mock("@/components/panels/MavlinkToolsPanel", () => ({ MavlinkToolsPanel: () => null }));
vi.mock("@/components/panels/RtkNtripPanel", () => ({ RtkNtripPanel: () => null }));
vi.mock("@/components/panels/PluginToolchainPanel", () => ({ PluginToolchainPanel: () => null }));
vi.mock("@/components/panels/MissionPlannerParityPanel", () => ({ MissionPlannerParityPanel: () => null }));
vi.mock("@/components/panels/VehicleSetupPanel", () => ({ VehicleSetupPanel: () => null }));
vi.mock("@/components/panels/RemoteLinkCard", () => ({ RemoteLinkCard: () => null }));
vi.mock("@/components/panels/MavlinkSigningCard", () => ({ MavlinkSigningCard: () => null }));
vi.mock("@/components/controls/GamepadMappingDialog", () => ({ GamepadMappingDialog: () => null }));

import { SettingsPanel } from "./SettingsPanel";
import { getQueryFn } from "@/lib/queryClient";
import { axeViolations } from "@/test/axe";
import { installRadixShims } from "@/test/radixShims";

beforeAll(installRadixShims);

let savedConnection: Array<{ key: string; value: unknown; category: string }> = [];
let savedOther: Record<string, Array<{ key: string; value: unknown; category: string }>> = {};
let failSettingsPost = false;
let missions: unknown[] = [];
let waypoints: unknown[] = [];
let fcFence: unknown = { success: true, points: [] };
let droneZones: unknown[] = [];
let fcMission: unknown = { success: true, waypoints: [] };
let connTest: unknown = { success: true, verified: false, probe: "device-node", simulated: true, message: "Serial device /dev/ttyACM0 is present; the flight controller itself was not probed" };
const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  const method = init?.method || "GET";
  if (url === "/api/settings/connection") return json(savedConnection);
  const category = /^\/api\/settings\/(\w+)$/.exec(url)?.[1];
  if (category && method === "GET") return json(savedOther[category] ?? []);
  if (url === "/api/settings" && method === "POST") return failSettingsPost ? json({ error: "disk full" }, 500) : json({ success: true });
  if (url === "/api/connections/test") return json(connTest);
  if (url === "/api/mavlink/fence/upload") return json({ success: true, uploadedPoints: 3 });
  if (url.startsWith("/api/mavlink/fence/download")) return json(fcFence);
  if (url === "/api/mavlink/mission/upload") return json({ success: true, uploadedItems: 3 });
  if (url === "/api/missions" && method === "POST") return json({ id: "new-m", ...JSON.parse(String(init?.body)) });
  if (url === "/api/missions") return json(missions);
  if (url === "/api/waypoints" && method === "POST") return json({ id: `w-${Math.random()}`, ...JSON.parse(String(init?.body)) });
  if (url.startsWith("/api/mavlink/mission/download")) return json(fcMission);
  if (url === "/api/geofences/d1" && method === "GET") return json({ success: true, droneId: "d1", enabled: true, zones: droneZones });
  if (url === "/api/geofences/d1" && method === "PUT") {
    droneZones = JSON.parse(String(init?.body)).zones;
    return json({ success: true, droneId: "d1", enabled: true, zones: droneZones });
  }
  if (/^\/api\/missions\/[^/]+\/waypoints$/.test(url)) return json(waypoints);
  if (url === "/api/firmware/catalog") return json({ success: true, entries: [] });
  if (url === "/api/drones/d1" && method === "PATCH") return json({ id: "d1", ...JSON.parse(String(init?.body)) });
  if (url === "/api/google/status") return json({ mode: "unconfigured", connected: false });
  return json({});
});
function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}
const calls = (url: string | RegExp, method = "GET") =>
  fetchMock.mock.calls.filter(([u, i]) => (typeof url === "string" ? String(u) === url : url.test(String(u))) && (i?.method || "GET") === method);
const bodyOf = (c: unknown[]) => JSON.parse(String((c[1] as RequestInit).body));
const zones = () => JSON.parse(localStorage.getItem("mouse_geofence_zones") || "[]");

/** Renders the panel; it opens on the guided setup's first step (Hardware), so go to Connections. */
async function renderPanel(tab: string | null = "Connections") {
  const client = new QueryClient({ defaultOptions: { queries: { queryFn: getQueryFn({ on401: "throw" }), retry: false }, mutations: { retry: false } } });
  const user = userEvent.setup();
  const view = render(
    <QueryClientProvider client={client}>
      <SettingsPanel />
    </QueryClientProvider>,
  );
  if (tab) await user.click(await screen.findByRole("tab", { name: tab }));
  return { user, ...view };
}

beforeEach(() => {
  savedConnection = [];
  savedOther = {};
  failSettingsPost = false;
  missions = [];
  waypoints = [];
  fcFence = { success: true, points: [] };
  droneZones = [];
  fcMission = { success: true, waypoints: [] };
  connTest = { success: true, verified: false, probe: "device-node", simulated: true, message: "Serial device /dev/ttyACM0 is present; the flight controller itself was not probed" };
  perms.list = ["system_settings"];
  app.selectedDrone = { id: "d1", connectionString: "tcp:10.0.0.5:5760" };
  localStorage.clear();
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
  [toast, toast.success, toast.error, toast.info, toast.warning].forEach((f) => f.mockReset());
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("SettingsPanel", () => {
  it("shows Access Restricted without system_settings and offers nothing to change", async () => {
    perms.list = ["view_map"];
    await renderPanel(null);
    expect(screen.getByText("Access Restricted")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Save All Settings/ })).toBeNull();
    expect(screen.queryByRole("tab")).toBeNull();
    expect(fetchMock.mock.calls.filter(([, i]) => (i?.method || "GET") !== "GET")).toHaveLength(0);
    expect(calls("/api/settings/connection")).toHaveLength(0);
  });

  it("shows the connection settings stored on the server", async () => {
    savedConnection = [
      { key: "radioEnabled", value: true, category: "connection" },
      { key: "radioFrequencyMHz", value: "868.000", category: "connection" },
    ];
    await renderPanel();
    expect(await screen.findByRole("textbox", { name: "Frequency (MHz)" })).toHaveValue("868.000");
    expect(screen.getByRole("switch", { name: "Enable Radio Connection" })).toBeChecked();
  });

  it("marks a change as unsaved and Save All writes it to the server", async () => {
    const { user } = await renderPanel();
    await user.click(screen.getByRole("button", { name: /WiFi/ }));
    expect(screen.getByText("Unsaved changes")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /Save All Settings/ }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("All settings saved successfully"));
    const posted = calls("/api/settings", "POST").map(bodyOf);
    expect(posted).toContainEqual({ key: "connectionType", value: "wifi", category: "connection" });
    expect(new Set(posted.map((p) => p.category))).toEqual(new Set(["connection", "sensor", "input", "camera", "network"]));
    expect(screen.queryByText("Unsaved changes")).toBeNull();
  });

  it("a failed save says so and keeps the changes marked unsaved", async () => {
    failSettingsPost = true;
    const { user } = await renderPanel();
    await user.click(screen.getByRole("button", { name: /WiFi/ }));
    await user.click(screen.getByRole("button", { name: /Save All Settings/ }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Failed to save settings"));
    expect(calls("/api/settings", "POST")).toHaveLength(1);
    expect(screen.getByText("Unsaved changes")).toBeInTheDocument();
  });

  it("tests the flight controller link with the settings on screen", async () => {
    savedConnection = [{ key: "fcBaud", value: "921600", category: "connection" }];
    const { user } = await renderPanel();
    await user.click(await screen.findByTestId("button-test-fc-connection"));
    // The device file exists but nothing answered: it must not read as connected.
    await waitFor(() => expect(toast.info).toHaveBeenCalledWith("FC: Serial device /dev/ttyACM0 is present; the flight controller itself was not probed"));
    expect(toast.success).not.toHaveBeenCalled();
    const [c] = calls("/api/connections/test", "POST");
    expect(bodyOf(c)).toMatchObject({ device: "fc", settings: { connectionType: "usb", fcBaud: "921600" } });
  });

  it("reports a connection as verified only when the server reached the device", async () => {
    connTest = { success: true, verified: true, probe: "tcp-connect", simulated: false, message: "TCP 10.0.0.5:5760 answered" };
    const { user } = await renderPanel();
    await user.click(await screen.findByTestId("button-test-fc-connection"));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("FC connection verified"));
    connTest = { success: false, verified: false, probe: "none", error: "Flight controller serial port is not set" };
    await user.click(await screen.findByTestId("button-test-fc-connection"));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("FC failed: Flight controller serial port is not set"));
  });

  describe("saved settings are not overwritten by opening the panel", () => {
    const inputEvents = vi.fn();
    const gpsDeniedEvents = vi.fn();
    beforeEach(() => {
      inputEvents.mockReset();
      gpsDeniedEvents.mockReset();
      window.addEventListener("input-settings-changed", inputEvents);
      window.addEventListener("gps-denied-config-changed", gpsDeniedEvents);
    });
    afterEach(() => {
      window.removeEventListener("input-settings-changed", inputEvents);
      window.removeEventListener("gps-denied-config-changed", gpsDeniedEvents);
    });

    it("opening Settings keeps the gamepad on: it shows the stored input settings and writes nothing", async () => {
      const stored = JSON.stringify({ rcProtocol: "elrs", rcFailsafe: false, gamepadDevice: "enabled", joystickDeadzone: "8" });
      localStorage.setItem("mouse_input_settings", stored);
      // The Save All copy is older; the live config (what the gamepad uses) wins.
      savedOther.input = [{ key: "gamepadDevice", value: "none", category: "input" }, { key: "joystickDeadzone", value: "5", category: "input" }];
      await renderPanel("Input");
      await waitFor(() => expect(calls("/api/settings/input")).toHaveLength(1));
      expect(screen.getByTestId("select-gamepad-mode")).toHaveTextContent("Enabled (auto-detect)");
      expect(screen.getByTestId("input-joystick-deadzone")).toHaveValue(8);
      expect(localStorage.getItem("mouse_input_settings")).toBe(stored);
      expect(inputEvents).not.toHaveBeenCalled();
    });

    it("an operator change to the input settings is stored and announced", async () => {
      const { user } = await renderPanel("Input");
      const deadzone = screen.getByTestId("input-joystick-deadzone");
      await user.clear(deadzone);
      await user.type(deadzone, "9");
      await waitFor(() => expect(JSON.parse(localStorage.getItem("mouse_input_settings") || "{}")).toMatchObject({ joystickDeadzone: "9", gamepadDevice: "none" }));
      expect(inputEvents).toHaveBeenCalled();
      expect((inputEvents.mock.calls.at(-1)![0] as CustomEvent).detail).toMatchObject({ joystickDeadzone: "9" });
    });

    it("opening Settings leaves the stored GPS-denied config alone; a change writes it", async () => {
      const stored = JSON.stringify({ enabled: false, method: "visual", useFlightHistory: false, useVisualMatching: true, gpsLostTimeoutSec: 30, minSatellites: 8 });
      localStorage.setItem("mouse_gps_denied_config", stored);
      const { user } = await renderPanel("Failsafe");
      expect(screen.getByTestId("input-gps-timeout")).toHaveValue(30);
      expect(screen.getByTestId("switch-gps-denied")).not.toBeChecked();
      expect(localStorage.getItem("mouse_gps_denied_config")).toBe(stored);
      expect(gpsDeniedEvents).not.toHaveBeenCalled();

      await user.click(screen.getByTestId("switch-gps-denied"));
      await waitFor(() => expect(JSON.parse(localStorage.getItem("mouse_gps_denied_config")!)).toMatchObject({ enabled: true, gpsLostTimeoutSec: 30, method: "visual" }));
      expect(gpsDeniedEvents).toHaveBeenCalledTimes(1);
    });
  });

  it("reloads every category Save All writes (sensor, camera, network too)", async () => {
    savedOther = {
      sensor: [{ key: "lidarAddress", value: "0x66", category: "sensor" }],
      camera: [{ key: "zoom", value: "4", category: "camera" }],
      network: [{ key: "syncPort", value: "9090", category: "network" }],
    };
    const { user } = await renderPanel("Sensors");
    expect(await screen.findByDisplayValue("0x66")).toBeInTheDocument();
    await user.click(screen.getByRole("tab", { name: "Camera" }));
    await waitFor(() => expect(screen.getByRole("slider", { name: "Digital zoom" })).toHaveValue("4"));
    await user.click(screen.getByRole("tab", { name: "Network" }));
    expect(screen.getByRole("spinbutton", { name: "Sync Port" })).toHaveValue(9090);
    for (const c of ["connection", "sensor", "input", "camera", "network"]) expect(calls(`/api/settings/${c}`)).toHaveLength(1);
  });

  it("a link to an Advanced tool opens the Advanced tab (not the Console)", async () => {
    await renderPanel();
    act(() => {
      window.dispatchEvent(new CustomEvent("settings-advanced-target", { detail: { target: "mavtools" } }));
    });
    await waitFor(() => expect(screen.getByRole("tab", { name: "Advanced" })).toHaveAttribute("aria-selected", "true"));
  });

  describe("Flight Controller Sync (FC-FENCE-SOURCE, FENCE-KIND, FC-MISSION-FIELDS)", () => {
    const zone = { id: "z1", name: "Field", type: "polygon", enabled: true, action: "rtl", points: [{ lat: 1, lng: 1 }, { lat: 1, lng: 2 }, { lat: 2, lng: 2 }] };
    const zoneSummary = () => screen.findByText(/zone\(s\) on this drone/);

    it("uploads the selected drone's keep-in zone, named, as the FC fence", async () => {
      droneZones = [zone];
      const { user } = await renderPanel();
      expect((await zoneSummary()).textContent).toBe("1 zone(s) on this drone; 1 can be the FC fence");
      await user.click(screen.getByTestId("button-upload-fc-fence"));
      await waitFor(() => expect(calls("/api/mavlink/fence/upload", "POST")).toHaveLength(1));
      expect(bodyOf(calls("/api/mavlink/fence/upload", "POST")[0])).toEqual({
        connectionString: "tcp:10.0.0.5:5760",
        zones: [zone],
        zoneId: "z1",
        droneId: "d1",
      });
    });

    it("ignores zones kept only in this browser", async () => {
      localStorage.setItem("mouse_geofence_zones", JSON.stringify([zone]));
      const { user } = await renderPanel();
      await zoneSummary();
      await user.click(screen.getByTestId("button-upload-fc-fence"));
      expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/No enabled geofence zone/));
      expect(calls("/api/mavlink/fence/upload", "POST")).toHaveLength(0);
    });

    it("refuses a no-fly zone as the FC fence and sends nothing", async () => {
      droneZones = [{ ...zone, kind: "exclusion" }];
      const { user } = await renderPanel();
      expect((await zoneSummary()).textContent).toBe("1 zone(s) on this drone; 0 can be the FC fence");
      await user.click(screen.getByTestId("button-upload-fc-fence"));
      expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/no-fly zones cannot be the FC fence/));
      expect(calls("/api/mavlink/fence/upload", "POST")).toHaveLength(0);
    });

    it("with no enabled zone, says so and sends nothing", async () => {
      droneZones = [{ ...zone, enabled: false }];
      const { user } = await renderPanel();
      await zoneSummary();
      await user.click(screen.getByTestId("button-upload-fc-fence"));
      expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/No enabled geofence zone/));
      expect(calls("/api/mavlink/fence/upload", "POST")).toHaveLength(0);
    });

    it("saves a downloaded fence to the drone as one imported zone beside the others", async () => {
      droneZones = [zone, { ...zone, id: "old", name: "FC Fence (Imported)" }];
      fcFence = { success: true, points: [{ lat: 3, lng: 3 }, { lat: 3, lng: 4 }, { lat: 4, lng: 4 }], action: 2, maxAltitude: 90 };
      const { user } = await renderPanel();
      await zoneSummary();
      await user.click(screen.getByTestId("button-download-fc-fence"));
      await waitFor(() => expect(calls("/api/geofences/d1", "PUT")).toHaveLength(1));
      const sent = bodyOf(calls("/api/geofences/d1", "PUT")[0]).zones;
      expect(sent).toHaveLength(2);
      expect(sent[0]).toMatchObject({ name: "FC Fence (Imported)", type: "polygon", kind: "inclusion", action: "land", maxAltitude: 90, minAltitude: 0 });
      expect(sent[0].points).toHaveLength(3);
      expect(sent[1].id).toBe("z1");
      // The map overlays read the mirror in this browser.
      await waitFor(() => expect(zones().map((z: { id: string }) => z.id)).toEqual([sent[0].id, "z1"]));
    });

    it("uploads the chosen mission's waypoints in order with lat/lng", async () => {
      missions = [{ id: "m9", name: "Latest" }];
      waypoints = [
        { id: "w2", order: 2, latitude: 29.71, longitude: -95.41, altitude: 40, action: "hover" },
        { id: "w1", order: 1, latitude: 29.7, longitude: -95.4, altitude: 30 },
      ];
      const { user } = await renderPanel();
      await within(screen.getByTestId("select-fc-mission")).findByText("Latest");
      await user.click(screen.getByTestId("button-upload-fc-mission"));
      await waitFor(() => expect(calls("/api/mavlink/mission/upload", "POST")).toHaveLength(1));
      expect(calls(/^\/api\/missions\/m9\/waypoints$/)).toHaveLength(1);
      expect(bodyOf(calls("/api/mavlink/mission/upload", "POST")[0])).toEqual({
        connectionString: "tcp:10.0.0.5:5760",
        waypoints: [
          { order: 1, lat: 29.7, lng: -95.4, altitude: 30, action: "flythrough", actionParams: {} },
          { order: 2, lat: 29.71, lng: -95.41, altitude: 40, action: "hover", actionParams: {} },
        ],
      });
    });

    it("keeps a downloaded FC mission as a new mission instead of discarding it", async () => {
      fcMission = {
        success: true,
        home: { lat: 29.69, lng: -95.39, altitude: 12 },
        waypoints: [
          { order: 1, lat: 29.7, lng: -95.4, altitude: 30, action: "flythrough", actionParams: {} },
          { order: 2, lat: 29.71, lng: -95.41, altitude: 40, action: "hover", actionParams: { hoverTime: 5 } },
        ],
      };
      const { user } = await renderPanel();
      await zoneSummary();
      await user.click(screen.getByTestId("button-download-fc-mission"));
      await waitFor(() => expect(calls("/api/waypoints", "POST")).toHaveLength(2));
      const [m] = calls("/api/missions", "POST");
      expect(bodyOf(m)).toMatchObject({ homeLatitude: 29.69, homeLongitude: -95.39, homeAltitude: 12, description: "Downloaded from the flight controller" });
      expect(calls("/api/waypoints", "POST").map(bodyOf)).toEqual([
        { missionId: "new-m", order: 1, latitude: 29.7, longitude: -95.4, altitude: 30, action: "flythrough", actionParams: {} },
        { missionId: "new-m", order: 2, latitude: 29.71, longitude: -95.41, altitude: 40, action: "hover", actionParams: { hoverTime: 5 } },
      ]);
      await waitFor(() => expect(toast.success).toHaveBeenCalledWith(expect.stringMatching(/^Saved as mission "FC mission .*" \(2 waypoints\)$/)));
    });

    it("a downloaded mission without a reported home uses the first waypoint and says so", async () => {
      fcMission = { success: true, home: null, waypoints: [{ order: 1, lat: 29.7, lng: -95.4, altitude: 30, action: "flythrough" }] };
      const { user } = await renderPanel();
      await zoneSummary();
      await user.click(screen.getByTestId("button-download-fc-mission"));
      await waitFor(() => expect(calls("/api/waypoints", "POST")).toHaveLength(1));
      expect(bodyOf(calls("/api/missions", "POST")[0])).toMatchObject({ homeLatitude: 29.7, homeLongitude: -95.4, homeAltitude: 0, description: expect.stringMatching(/no home position/) });
    });

    it("with no mission, says so and sends nothing", async () => {
      const { user } = await renderPanel();
      await zoneSummary();
      await user.click(screen.getByTestId("button-upload-fc-mission"));
      expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/No mission to upload/));
      expect(calls("/api/mavlink/mission/upload", "POST")).toHaveLength(0);
    });

    it("without a selected drone's link nothing is sent", async () => {
      app.selectedDrone = null;
      missions = [{ id: "m9", name: "Latest" }];
      const { user } = await renderPanel();
      expect(await screen.findByTestId("text-fc-fence-zones")).toHaveTextContent("No drone selected");
      await user.click(screen.getByTestId("button-upload-fc-fence"));
      await user.click(screen.getByTestId("button-upload-fc-mission"));
      expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/No FC connection/));
      expect(calls(/\/api\/mavlink\//, "POST")).toHaveLength(0);
      expect(calls(/\/api\/geofences/)).toHaveLength(0);
    });
  });

  it("shows no hardware as this drone's until it is entered, and saves the motor count to the drone", async () => {
    localStorage.setItem("mouse_selected_drone", JSON.stringify({ id: "d1", name: "Alpha" }));
    const { user } = await renderPanel(null);
    const card = (await screen.findByTestId("button-edit-hardware")).closest("[class*='border-2']") as HTMLElement;
    expect(within(card).getAllByText("Not set")).toHaveLength(7);
    expect(card.textContent).not.toMatch(/Orange Cube|Here3|Raspberry Pi/);
    await user.click(screen.getByTestId("button-edit-hardware"));
    await user.type(screen.getByTestId("input-hardware-fc"), "Pixhawk 6C");
    await user.click(screen.getByTestId("button-edit-hardware"));
    await waitFor(() => expect(calls("/api/drones/d1", "PATCH")).toHaveLength(1));
    expect(bodyOf(calls("/api/drones/d1", "PATCH")[0])).toEqual({ motorCount: 4 });
    expect(within(card).getByText("Pixhawk 6C")).toBeInTheDocument();
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Hardware configuration saved; the drone's motor count is updated"));
  });

  it("has no axe (WCAG A/AA) violations on the Connections tab", async () => {
    const { container } = await renderPanel();
    await screen.findByTestId("card-fc-sync");
    expect(await axeViolations(container)).toEqual([]);
  });

  it("switches tabs from the tab list", async () => {
    const { user } = await renderPanel();
    expect(screen.queryByTestId("input-lidar-address")).toBeNull();
    await user.click(screen.getByRole("tab", { name: "Hardware" }));
    expect(within(screen.getByRole("tabpanel")).getByTestId("input-lidar-address")).toBeInTheDocument();
  });
});
