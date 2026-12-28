import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { useNoFlyZones } from "./useNoFlyZones";

const fetchMock = vi.fn();
const zone = (id: string, enabled = true) => ({ id, name: id, enabled, points: [] });

beforeEach(() => {
  localStorage.clear();
  fetchMock.mockReset().mockResolvedValue({ ok: true, json: async () => ({ zones: [] }) });
  vi.stubGlobal("fetch", fetchMock);
  // A browser position by default; tests that need none remove it.
  Object.defineProperty(navigator, "geolocation", {
    value: { getCurrentPosition: (ok: PositionCallback) => ok({ coords: { latitude: 29.7, longitude: -95.4 } } as any) },
    configurable: true,
  });
});
afterEach(() => vi.unstubAllGlobals());

describe("useNoFlyZones", () => {
  it("merges enabled local and live zones and drops disabled ones", async () => {
    localStorage.setItem("mouse_geofence_zones", JSON.stringify([zone("local"), zone("off", false)]));
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ zones: [zone("live"), zone("live-off", false)] }) });
    const { result } = renderHook(() => useNoFlyZones());
    await waitFor(() => expect(result.current.map((z) => z.id)).toEqual(["local", "live"]));
  });

  it("asks for live zones within the display range (miles to metres, clamped to 1-200)", async () => {
    localStorage.setItem("mouse_airspace_display_range_miles", "500");
    renderHook(() => useNoFlyZones());
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(fetchMock.mock.calls[0][0]).toContain(`radiusMeters=${Math.round(200 * 1609.344)}`);
  });

  it("uses the browser position when the vehicle has reported none", async () => {
    renderHook(() => useNoFlyZones());
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(fetchMock.mock.calls[0][0]).toContain("lat=29.7&lng=-95.4");
  });

  it("with no vehicle or browser position, makes no live lookup (no made-up centre)", async () => {
    Object.defineProperty(navigator, "geolocation", { value: undefined, configurable: true });
    const { result } = renderHook(() => useNoFlyZones());
    await act(async () => {});
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.current).toEqual([]);
    const denied = { getCurrentPosition: (_ok: PositionCallback, fail?: PositionErrorCallback) => fail?.({ code: 1 } as any) };
    Object.defineProperty(navigator, "geolocation", { value: denied, configurable: true });
    renderHook(() => useNoFlyZones());
    await act(async () => {});
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("follows the vehicle's reported position, refetching once it moves a quarter of the range", async () => {
    Object.defineProperty(navigator, "geolocation", { value: undefined, configurable: true });
    localStorage.setItem("mouse_airspace_display_range_miles", "10");
    renderHook(() => useNoFlyZones());
    const telemetry = (detail: unknown) => act(() => { window.dispatchEvent(new CustomEvent("telemetry-update", { detail })); });
    telemetry({ position: { lat: 0, lng: 0 } });
    telemetry({ latitude: "x", longitude: 2 });
    expect(fetchMock).not.toHaveBeenCalled();
    telemetry({ position: { lat: 35.36, lng: 149.16 } });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(fetchMock.mock.calls[0][0]).toContain("lat=35.36&lng=149.16");
    telemetry({ latitude: 35.37, longitude: 149.16 }); // about 1.1 km: well inside a quarter of 16 km
    expect(fetchMock).toHaveBeenCalledTimes(1);
    telemetry({ latitude: 35.42, longitude: 149.16 }); // about 6.7 km
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(fetchMock.mock.calls[1][0]).toContain("lat=35.42&lng=149.16");
  });

  it("an unconfigured provider, an HTTP error or a network error yields no live zones", async () => {
    for (const reply of [
      () => Promise.resolve({ ok: true, json: async () => ({ configured: false, zones: [zone("x")] }) }),
      () => Promise.resolve({ ok: false, json: async () => ({}) }),
      () => Promise.reject(new Error("offline")),
    ]) {
      fetchMock.mockReset().mockImplementation(reply);
      const { result, unmount } = renderHook(() => useNoFlyZones());
      await waitFor(() => expect(fetchMock).toHaveBeenCalled());
      await act(async () => {});
      expect(result.current).toEqual([]);
      unmount();
    }
  });

  it("reloads local zones on geofence-updated and ignores corrupt storage", async () => {
    const { result } = renderHook(() => useNoFlyZones());
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(result.current).toEqual([]);
    localStorage.setItem("mouse_geofence_zones", JSON.stringify([zone("new")]));
    act(() => { window.dispatchEvent(new Event("geofence-updated")); });
    expect(result.current.map((z) => z.id)).toEqual(["new"]);
    localStorage.setItem("mouse_geofence_zones", "{bad");
    act(() => { window.dispatchEvent(new StorageEvent("storage", { key: "mouse_geofence_zones" })); });
    expect(result.current).toEqual([]);
    localStorage.setItem("mouse_geofence_zones", JSON.stringify({ not: "an array" }));
    act(() => { window.dispatchEvent(new Event("geofence-updated")); });
    expect(result.current).toEqual([]);
  });

  it("refetches with the new radius when the display range changes", async () => {
    renderHook(() => useNoFlyZones());
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    localStorage.setItem("mouse_airspace_display_range_miles", "10");
    act(() => { window.dispatchEvent(new Event("airspace-display-range-changed")); });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(fetchMock.mock.calls[1][0]).toContain(`radiusMeters=${Math.round(10 * 1609.344)}`);
  });
});
