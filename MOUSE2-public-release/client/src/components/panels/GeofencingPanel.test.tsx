import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const { toastError, toastSuccess, perms } = vi.hoisted(() => ({
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
  perms: { list: ["manage_geofences"] as string[] },
}));
vi.mock("sonner", () => ({ toast: { success: toastSuccess, error: toastError, info: vi.fn(), warning: vi.fn() } }));
vi.mock("@/hooks/usePermissions", () => ({
  usePermissions: () => ({ hasPermission: (p: string) => perms.list.includes(p), isLoggedIn: true, getRole: () => "operator" }),
}));
vi.mock("@/contexts/AppStateContext", () => ({ useAppState: () => ({ selectedDrone: null }) }));
vi.mock("@/components/shared/FcConnectionBadge", () => ({ FcConnectionBadge: () => null, useFcConnectionString: () => "" }));
vi.mock("./ServerGeofenceFeedCard", () => ({ ServerGeofenceFeedCard: () => null }));
vi.mock("@/components/map/NoFlyZoneLegend", () => ({ NoFlyZoneLegend: () => null }));
vi.mock("@/components/map/MapKeyboardAccess", () => ({ MapKeyboardAccess: () => null }));
// Leaflet needs a real layout engine; the form logic under test does not.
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
import { axeViolations } from "@/test/axe";

type StoredZone = { name: string; radius?: number; minAltitude?: number | null; maxAltitude?: number | null };
const stored = (): StoredZone[] => JSON.parse(localStorage.getItem("mouse_geofence_zones") || "[]");

async function fillCircle(user: ReturnType<typeof userEvent.setup>, f: { name?: string; lat?: string; lng?: string; radius?: string; min?: string; max?: string }) {
  const set = async (id: string, v: string | undefined) => {
    if (v === undefined) return;
    const el = screen.getByTestId(id);
    await user.clear(el);
    if (v !== "") await user.type(el, v);
  };
  await set("input-zone-name", f.name ?? "Test zone");
  await set("input-geofence-lat", f.lat ?? "29.7");
  await set("input-geofence-lng", f.lng ?? "-95.4");
  await set("input-geofence-radius", f.radius);
  await set("input-new-min-altitude", f.min);
  await set("input-new-max-altitude", f.max);
  await user.click(screen.getByTestId("button-create-geofence"));
}

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("mouse_geofence_zones", "[]");
  toastError.mockReset();
  toastSuccess.mockReset();
  perms.list = ["manage_geofences"];
});

describe("GeofencingPanel zone creation", () => {
  it("creates a circle zone and keeps an explicit 0 m floor", async () => {
    const user = userEvent.setup();
    render(<GeofencingPanel />);
    await fillCircle(user, { radius: "250", min: "0", max: "90" });
    expect(toastError).not.toHaveBeenCalled();
    const zones = stored();
    expect(zones).toHaveLength(1);
    expect(zones[0]).toMatchObject({ name: "Test zone", radius: 250, minAltitude: 0, maxAltitude: 90 });
  });

  it("stores a cleared ceiling as no limit, not 0 m or NaN", async () => {
    const user = userEvent.setup();
    render(<GeofencingPanel />);
    await fillCircle(user, { max: "" });
    const [zone] = stored();
    expect(zone).toBeDefined();
    expect(zone.maxAltitude ?? null).toBeNull();
  });

  it.each([
    [{ radius: "0" }, /Radius/],
    [{ radius: "-50" }, /Radius/],
    [{ lat: "95" }, /Latitude/],
    [{ lng: "200" }, /Longitude/],
    [{ min: "100", max: "50" }, /below the maximum/],
    [{ max: "0" }, /above 0/],
  ])("refuses invalid input %o", async (fields, message) => {
    const user = userEvent.setup();
    render(<GeofencingPanel />);
    await fillCircle(user, fields);
    expect(toastError).toHaveBeenCalledWith(expect.stringMatching(message));
    expect(stored()).toHaveLength(0);
  });

  it("shows view-only state without the manage_geofences permission", () => {
    perms.list = [];
    render(<GeofencingPanel />);
    expect(screen.queryByTestId("button-create-geofence")).toBeNull();
  });

  it("has no axe (WCAG A/AA) violations", async () => {
    localStorage.setItem("mouse_geofence_zones", JSON.stringify([{ id: "z1", name: "Field", type: "circle", enabled: true, action: "rtl", center: { lat: 29.7, lng: -95.4 }, radius: 300, maxAltitude: 90, minAltitude: 0 }]));
    const user = userEvent.setup();
    const { container } = render(<GeofencingPanel />);
    await user.click(screen.getByTestId("geofence-zone-z1"));
    expect(await axeViolations(container)).toEqual([]);
  });
});
