/**
 * GeofencingPanel: drawn polygons, map placement, enable/disable, delete and
 * altitude edits of stored zones (what the geofence enforcer and the FC fence
 * upload read from mouse_geofence_zones). Same mocks as GeofencingPanel.test.tsx;
 * MapKeyboardAccess is replaced by a button that "places" a point.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const { toast, perms, place } = vi.hoisted(() => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
  perms: { list: ["manage_geofences"] as string[] },
  place: { next: { lat: 0, lng: 0 } },
}));
vi.mock("sonner", () => ({ toast }));
vi.mock("@/hooks/usePermissions", () => ({
  usePermissions: () => ({ hasPermission: (p: string) => perms.list.includes(p), isLoggedIn: true, getRole: () => "operator" }),
}));
vi.mock("@/contexts/AppStateContext", () => ({ useAppState: () => ({ selectedDrone: null }) }));
vi.mock("@/components/shared/FcConnectionBadge", () => ({ FcConnectionBadge: () => null, useFcConnectionString: () => "" }));
vi.mock("./ServerGeofenceFeedCard", () => ({ ServerGeofenceFeedCard: () => null }));
vi.mock("./LostLinkCard", () => ({ LostLinkCard: () => null }));
vi.mock("@/components/map/NoFlyZoneLegend", () => ({ NoFlyZoneLegend: () => null }));
vi.mock("@/components/map/MapKeyboardAccess", () => ({
  MapKeyboardAccess: ({ onPlace }: { onPlace?: (lat: number, lng: number) => void }) => (
    <button data-testid="map-place" disabled={!onPlace} onClick={() => onPlace?.(place.next.lat, place.next.lng)}>place</button>
  ),
}));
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

const stored = (): any[] => JSON.parse(localStorage.getItem("mouse_geofence_zones") || "[]");
const ZONE = { id: "z1", name: "Field", type: "circle", enabled: true, action: "rtl", center: { lat: 29.7, lng: -95.4 }, radius: 300, maxAltitude: 90, minAltitude: 0 };
const fetchMock = vi.fn();

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("mouse_geofence_zones", "[]");
  for (const f of Object.values(toast)) f.mockReset();
  perms.list = ["manage_geofences"];
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

async function placeAt(user: ReturnType<typeof userEvent.setup>, lat: number, lng: number) {
  place.next = { lat, lng };
  await user.click(screen.getByTestId("map-place"));
}

describe("GeofencingPanel: drawing", () => {
  it("a hand-drawn boundary needs 3 points; undo removes the last one", async () => {
    const user = userEvent.setup();
    render(<GeofencingPanel />);
    await user.click(screen.getByTestId("button-zone-shape-custom"));
    await user.type(screen.getByTestId("input-zone-name"), "No-fly yard");
    expect(screen.getByTestId("map-place")).toBeDisabled(); // not drawing yet
    await user.click(screen.getByRole("button", { name: /Start Drawing Boundary/ }));
    await placeAt(user, 29.70, -95.40);
    await placeAt(user, 29.70, -95.39);
    await user.click(screen.getByTestId("button-create-geofence"));
    expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/at least 3 points/));
    expect(stored()).toHaveLength(0);

    await placeAt(user, 1, 1); // a mistake
    await user.click(screen.getByRole("button", { name: /Undo/ }));
    await placeAt(user, 29.71, -95.39);
    await user.click(screen.getByTestId("button-create-geofence"));
    const [zone] = stored();
    expect(zone).toMatchObject({ name: "No-fly yard", type: "custom", enabled: true, action: "rtl", kind: "inclusion" });
    expect(zone.points).toEqual([{ lat: 29.7, lng: -95.4 }, { lat: 29.7, lng: -95.39 }, { lat: 29.71, lng: -95.39 }]);
  });

  it("placing on the map while drawing a circle sets its centre; cancel stops drawing", async () => {
    const user = userEvent.setup();
    render(<GeofencingPanel />);
    await user.type(screen.getByTestId("input-zone-name"), "Pad");
    await user.click(screen.getByRole("button", { name: /Click Map to Set Center/ }));
    await placeAt(user, 29.123456789, -95.987654321);
    expect((screen.getByTestId("input-geofence-lat") as HTMLInputElement).value).toBe("29.123457");
    expect((screen.getByTestId("input-geofence-lng") as HTMLInputElement).value).toBe("-95.987654");
    await user.click(screen.getByRole("button", { name: /^Cancel$/ }));
    expect(screen.getByTestId("map-place")).toBeDisabled();
    await user.click(screen.getByTestId("button-create-geofence"));
    expect(stored()[0]).toMatchObject({ name: "Pad", center: { lat: 29.123457, lng: -95.987654 }, radius: 500, maxAltitude: 120, minAltitude: 0 });
  });

  it("a zone needs a name", async () => {
    const user = userEvent.setup();
    render(<GeofencingPanel />);
    await user.type(screen.getByTestId("input-geofence-lat"), "29.7");
    await user.type(screen.getByTestId("input-geofence-lng"), "-95.4");
    await user.click(screen.getByTestId("button-create-geofence"));
    expect(toast.error).toHaveBeenCalledWith("Please enter a zone name");
    expect(stored()).toHaveLength(0);
  });

  it("a fresh install starts with no zones (no placeholder perimeter at a fixed site)", () => {
    localStorage.removeItem("mouse_geofence_zones");
    render(<GeofencingPanel />);
    expect(stored()).toEqual([]);
    expect(screen.getByTestId("geofence-sync-status")).toHaveTextContent(/No drone selected/);
  });

  it("the old placeholder perimeter saved by earlier versions is dropped", () => {
    localStorage.setItem(
      "mouse_geofence_zones",
      JSON.stringify([{ id: "home_zone", name: "Home Base Perimeter", type: "circle", enabled: true, action: "rtl", center: { lat: 36.0957, lng: -79.4378 }, radius: 500 }]),
    );
    render(<GeofencingPanel />);
    expect(stored()).toEqual([]);
  });

  it("address search fills the position and name", async () => {
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => [{ lat: "29.5", lon: "-95.1", display_name: "Rice Stadium, Houston, TX" }] });
    const user = userEvent.setup();
    render(<GeofencingPanel />);
    await user.type(screen.getByTestId("input-geofence-address"), "rice stadium");
    await user.click(screen.getByRole("button", { name: "Search" }));
    await waitFor(() => expect((screen.getByTestId("input-geofence-lat") as HTMLInputElement).value).toBe("29.500000"));
    expect(fetchMock.mock.calls[0][0]).toBe("/api/geocode?q=rice%20stadium");
    expect((screen.getByTestId("input-zone-name") as HTMLInputElement).value).toBe("Rice Stadium");
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => [] });
    await user.click(screen.getByRole("button", { name: "Search" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Location not found"));
    fetchMock.mockRejectedValueOnce(new Error("offline"));
    await user.click(screen.getByRole("button", { name: "Search" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Search failed"));
  });
});

describe("GeofencingPanel: stored zones", () => {
  beforeEach(() => localStorage.setItem("mouse_geofence_zones", JSON.stringify([ZONE])));

  it("disabling a zone is persisted and announced to the enforcer", async () => {
    const updates = vi.fn();
    window.addEventListener("geofence-updated", updates);
    const user = userEvent.setup();
    render(<GeofencingPanel />);
    updates.mockClear();
    await user.click(screen.getByTestId("toggle-geofence-z1"));
    expect(stored()[0].enabled).toBe(false);
    expect(updates).toHaveBeenCalled();
    expect(toast.success).toHaveBeenCalledWith("Geofence disabled");
    window.removeEventListener("geofence-updated", updates);
  });

  it("deleting the selected zone removes it", async () => {
    const user = userEvent.setup();
    render(<GeofencingPanel />);
    await user.click(screen.getByTestId("geofence-zone-z1"));
    await user.click(screen.getByTestId("button-delete-geofence"));
    expect(stored()).toEqual([]);
    expect(screen.queryByTestId("button-delete-geofence")).toBeNull();
  });

  it("altitude edits are saved, a blank ceiling means no limit, and an inverted pair is flagged", async () => {
    const user = userEvent.setup();
    render(<GeofencingPanel />);
    await user.click(screen.getByTestId("geofence-zone-z1"));
    const max = screen.getByTestId("input-max-altitude");
    const min = screen.getByTestId("input-min-altitude");
    await user.clear(max);
    expect(stored()[0].maxAltitude).toBeUndefined();
    expect(screen.queryByTestId("text-altitude-error")).toBeNull();
    await user.type(max, "40");
    await user.clear(min);
    await user.type(min, "60");
    expect(stored()[0]).toMatchObject({ maxAltitude: 40, minAltitude: 60 });
    expect(screen.getByTestId("text-altitude-error").textContent).toMatch(/below the maximum/);
  });
});
