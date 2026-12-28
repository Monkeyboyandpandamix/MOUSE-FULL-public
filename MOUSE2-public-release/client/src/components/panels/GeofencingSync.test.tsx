/**
 * GEOFENCE-SYNC: with a drone selected, the Geofencing panel loads that drone's
 * zones from the server and saves edits back (PUT /api/geofences/:droneId),
 * where the server-side enforcer reads them. Zones kept only in this browser
 * by earlier versions can be saved to the drone once.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const { toast, perms, drone } = vi.hoisted(() => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
  perms: { list: ["manage_geofences"] as string[] },
  drone: { current: { id: "d1", name: "Alpha" } as any },
}));
vi.mock("sonner", () => ({ toast }));
vi.mock("@/hooks/usePermissions", () => ({
  usePermissions: () => ({ hasPermission: (p: string) => perms.list.includes(p), isLoggedIn: true, getRole: () => "operator" }),
}));
vi.mock("@/contexts/AppStateContext", () => ({ useAppState: () => ({ selectedDrone: drone.current }) }));
vi.mock("@/components/shared/FcConnectionBadge", () => ({ FcConnectionBadge: () => null, useFcConnectionString: () => "" }));
vi.mock("./ServerGeofenceFeedCard", () => ({ ServerGeofenceFeedCard: () => null }));
vi.mock("./LostLinkCard", () => ({ LostLinkCard: () => null }));
vi.mock("@/components/map/NoFlyZoneLegend", () => ({ NoFlyZoneLegend: () => null }));
vi.mock("@/components/map/MapKeyboardAccess", () => ({ MapKeyboardAccess: () => null }));
vi.mock("leaflet", () => ({ default: { Icon: { Default: { prototype: {}, mergeOptions: vi.fn() } } } }));
vi.mock("leaflet/dist/leaflet.css", () => ({}));
vi.mock("react-leaflet", () => ({
  MapContainer: ({ children }: { children?: unknown }) => <div data-testid="map">{children as never}</div>,
  TileLayer: () => null,
  Circle: () => null,
  Polygon: () => null,
  Marker: () => null,
  useMapEvents: () => null,
  useMap: () => ({ setView: vi.fn(), flyTo: vi.fn(), getZoom: () => 13 }),
}));

import { GeofencingPanel } from "./GeofencingPanel";

const SERVER_ZONE = { id: "s1", name: "Survey field", type: "circle", enabled: true, action: "land", kind: "inclusion", center: { lat: 29.7, lng: -95.4 }, radius: 300, maxAltitude: 90, minAltitude: 0 };
const fetchMock = vi.fn();
const json = (body: unknown, ok = true, status = 200) => ({ ok, status, statusText: ok ? "OK" : "Error", json: async () => body });

beforeEach(() => {
  localStorage.clear();
  for (const f of Object.values(toast)) f.mockReset();
  perms.list = ["manage_geofences"];
  drone.current = { id: "d1", name: "Alpha" };
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe("GeofencingPanel: zones saved on the drone", () => {
  it("loads the selected drone's zones and mirrors them for the map", async () => {
    fetchMock.mockResolvedValueOnce(json({ success: true, droneId: "d1", enabled: true, zones: [SERVER_ZONE] }));
    render(<GeofencingPanel />);
    await waitFor(() => expect(screen.getByTestId("geofence-sync-status")).toHaveTextContent(/Saved to Alpha/));
    expect(fetchMock.mock.calls[0][0]).toBe("/api/geofences/d1");
    expect(screen.getAllByText("Survey field").length).toBeGreaterThan(0);
    expect(JSON.parse(localStorage.getItem("mouse_geofence_zones") || "[]")).toEqual([SERVER_ZONE]);
    // Loading alone saves nothing.
    await new Promise((r) => setTimeout(r, 800));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("an edit is saved to the drone", async () => {
    fetchMock.mockResolvedValueOnce(json({ success: true, droneId: "d1", enabled: true, zones: [SERVER_ZONE] }));
    const user = userEvent.setup();
    render(<GeofencingPanel />);
    await waitFor(() => expect(screen.getByTestId("geofence-sync-status")).toHaveTextContent(/Saved to Alpha/));
    fetchMock.mockResolvedValueOnce(json({ success: true, droneId: "d1", enabled: false, zones: [{ ...SERVER_ZONE, enabled: false }] }));
    await user.click(screen.getByTestId("toggle-geofence-s1"));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2), { timeout: 3000 });
    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toBe("/api/geofences/d1");
    expect(init.method).toBe("PUT");
    expect(JSON.parse(init.body)).toEqual({ zones: [{ ...SERVER_ZONE, enabled: false }] });
    await waitFor(() => expect(screen.getByTestId("geofence-sync-status")).toHaveTextContent(/Saved to Alpha/));
  });

  it("a refused save is shown, not hidden", async () => {
    fetchMock.mockResolvedValueOnce(json({ success: true, droneId: "d1", enabled: true, zones: [SERVER_ZONE] }));
    const user = userEvent.setup();
    render(<GeofencingPanel />);
    await waitFor(() => expect(screen.getByTestId("geofence-sync-status")).toHaveTextContent(/Saved to Alpha/));
    fetchMock.mockResolvedValueOnce(json({ success: false, error: "Insufficient permissions: manage_geofences required" }, false, 403));
    await user.click(screen.getByTestId("toggle-geofence-s1"));
    await waitFor(() => expect(screen.getByTestId("geofence-sync-status")).toHaveTextContent(/Not saved: Insufficient permissions/), { timeout: 3000 });
    expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/not saved/i));
  });

  it("zones an earlier version kept in this browser can be saved to the drone once", async () => {
    const legacy = { ...SERVER_ZONE, id: "old1", name: "Old yard" };
    localStorage.setItem("mouse_geofence_zones", JSON.stringify([legacy]));
    fetchMock.mockResolvedValueOnce(json({ success: true, droneId: "d1", enabled: false, zones: [] }));
    const user = userEvent.setup();
    render(<GeofencingPanel />);
    await waitFor(() => expect(screen.getByTestId("geofence-legacy-import")).toBeInTheDocument());
    fetchMock.mockResolvedValueOnce(json({ success: true, droneId: "d1", enabled: true, zones: [legacy] }));
    await user.click(screen.getByRole("button", { name: /Save them to Alpha/ }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2), { timeout: 3000 });
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).zones).toEqual([legacy]);
    expect(screen.queryByTestId("geofence-legacy-import")).not.toBeInTheDocument();
    expect(localStorage.getItem("mouse_geofence_zones_legacy")).toBeNull();
  });
});
