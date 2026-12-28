/**
 * AppStateProvider: session and selected drone (the drone whose connection
 * string commands go to), plus TelemetryProvider's arm-state relay.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";

const { prefs, drones, qc } = vi.hoisted(() => ({
  prefs: { get: vi.fn(), update: vi.fn() },
  drones: { get: vi.fn() },
  qc: { setQueryData: vi.fn(), invalidateQueries: vi.fn(), clear: vi.fn() },
}));
vi.mock("@/lib/api", () => ({ operatorPreferencesApi: prefs, dronesApi: drones }));
vi.mock("@/lib/queryClient", () => ({ queryClient: qc }));
vi.mock("@/hooks/useOperatorPreferences", () => ({ operatorPreferencesQueryKey: ["/api/operator/preferences"] }));

import { AppStateProvider, useAppState } from "./AppStateContext";
import { TelemetryProvider, useTelemetry } from "./TelemetryContext";
import { readStoredSelectedDrone, readStoredSession, writeStoredSession } from "@/lib/clientState";

const wrapper = ({ children }: { children: ReactNode }) => <AppStateProvider>{children}</AppStateProvider>;
const user = { id: "u1", username: "op", fullName: "Op", role: "operator", enabled: true };
const D1 = { id: "d1", name: "Alpha", connectionString: "udpout:10.0.0.1:14550" } as any;
const D2 = { id: "d2", name: "Bravo", connectionString: "udpout:10.0.0.2:14550" } as any;
const fetchMock = vi.fn();

beforeEach(() => {
  localStorage.clear();
  prefs.get.mockReset().mockResolvedValue({ selectedDroneId: null });
  prefs.update.mockReset().mockResolvedValue({ selectedDroneId: "d1" });
  drones.get.mockReset();
  qc.setQueryData.mockReset();
  qc.invalidateQueries.mockReset();
  qc.clear.mockReset();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

describe("AppStateProvider", () => {
  it("useAppState outside the provider is a programming error", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(() => renderHook(() => useAppState())).toThrow(/within AppStateProvider/);
  });

  it("selecting a drone stores it (the command target) and saves the preference when logged in", async () => {
    writeStoredSession({ user, isLoggedIn: true });
    const { result } = renderHook(() => useAppState(), { wrapper });
    act(() => result.current.selectDrone(D1));
    expect(result.current.selectedDrone).toEqual(D1);
    expect(readStoredSelectedDrone()).toEqual(D1);
    await waitFor(() => expect(prefs.update).toHaveBeenCalledWith({ selectedDroneId: "d1" }));
    await waitFor(() => expect(qc.setQueryData).toHaveBeenCalled());
    act(() => result.current.selectDrone(null));
    expect(readStoredSelectedDrone()).toBeNull();
    expect(prefs.update).toHaveBeenLastCalledWith({ selectedDroneId: null });
  });

  it("logged out, selection is local only", () => {
    const { result } = renderHook(() => useAppState(), { wrapper });
    act(() => result.current.selectDrone(D1));
    expect(prefs.update).not.toHaveBeenCalled();
    expect(prefs.get).not.toHaveBeenCalled();
  });

  it("clearSession logs out and forgets the drone", () => {
    const { result } = renderHook(() => useAppState(), { wrapper });
    act(() => result.current.setSession({ user, isLoggedIn: true }));
    expect(result.current.isLoggedIn).toBe(true);
    expect(readStoredSession().isLoggedIn).toBe(true);
    act(() => result.current.selectDrone(D1));
    act(() => result.current.clearSession());
    expect(result.current.isLoggedIn).toBe(false);
    expect(result.current.selectedDrone).toBeNull();
    expect(readStoredSelectedDrone()).toBeNull();
    expect(readStoredSession().isLoggedIn).toBe(false);
    // The next user in this tab must not see the previous user's cached lists.
    expect(qc.clear).toHaveBeenCalled();
  });

  it("a session ended elsewhere (expiry, another tab) also drops the query cache", () => {
    renderHook(() => useAppState(), { wrapper });
    act(() => { window.dispatchEvent(new CustomEvent("session-change", { detail: { user, isLoggedIn: true } })); });
    expect(qc.clear).not.toHaveBeenCalled();
    act(() => { window.dispatchEvent(new CustomEvent("session-change", { detail: { user: null, isLoggedIn: false } })); });
    expect(qc.clear).toHaveBeenCalledTimes(1);
  });

  it("follows session-change and drone-selected events from other components", () => {
    const { result } = renderHook(() => useAppState(), { wrapper });
    act(() => { window.dispatchEvent(new CustomEvent("session-change", { detail: { user, isLoggedIn: "yes" } })); });
    expect(result.current.session).toEqual({ user, isLoggedIn: false }); // only literal true logs in
    act(() => { window.dispatchEvent(new CustomEvent("drone-selected", { detail: D2 })); });
    expect(result.current.selectedDrone).toEqual(D2);
    act(() => { window.dispatchEvent(new CustomEvent("drone-selected", { detail: null })); });
    expect(result.current.selectedDrone).toBeNull();
  });

  it("refreshSelectedDrone reloads the drone, drops a deleted one and reports other errors", async () => {
    const { result } = renderHook(() => useAppState(), { wrapper });
    expect(await result.current.refreshSelectedDrone("  ")).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();

    fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ ...D1, connectionString: "udpout:10.0.0.9:14550" }) });
    await act(async () => { await result.current.refreshSelectedDrone("d1"); });
    expect(fetchMock.mock.calls[0][0]).toBe("/api/drones/d1");
    expect((readStoredSelectedDrone() as any).connectionString).toBe("udpout:10.0.0.9:14550");

    fetchMock.mockResolvedValueOnce({ ok: false, status: 404, json: async () => ({}) });
    await act(async () => { await result.current.refreshSelectedDrone("d1"); });
    expect(result.current.selectedDrone).toBeNull();
    expect(readStoredSelectedDrone()).toBeNull();

    fetchMock.mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({}) });
    await expect(result.current.refreshSelectedDrone("d1")).rejects.toThrow("Failed to refresh drone (500)");
  });

  it("restores the server-side preferred drone when logged in", async () => {
    writeStoredSession({ user, isLoggedIn: true });
    prefs.get.mockResolvedValue({ selectedDroneId: "d2" });
    drones.get.mockResolvedValue(D2);
    const { result } = renderHook(() => useAppState(), { wrapper });
    await waitFor(() => expect(result.current.selectedDrone).toEqual(D2));
    expect(drones.get).toHaveBeenCalledWith("d2");
  });

  // COV7-TARGET (fixed): dispatchBackendCommand takes the connection string from the
  // stored selection, so the restored drone must be stored too, or the UI shows drone B
  // while commands go to drone A.
  it("the restored drone is also the stored command target", async () => {
    localStorage.setItem("mouse_selected_drone", JSON.stringify(D1));
    writeStoredSession({ user, isLoggedIn: true });
    prefs.get.mockResolvedValue({ selectedDroneId: "d2" });
    drones.get.mockResolvedValue(D2);
    const { result } = renderHook(() => useAppState(), { wrapper });
    await waitFor(() => expect(result.current.selectedDrone).toEqual(D2));
    expect(readStoredSelectedDrone()).toEqual(D2);
  });

  it("a drone the operator selects before the preference arrives is kept", async () => {
    localStorage.setItem("mouse_selected_drone", JSON.stringify(D1));
    writeStoredSession({ user, isLoggedIn: true });
    let resolvePrefs: (v: unknown) => void = () => {};
    prefs.get.mockReturnValue(new Promise((r) => { resolvePrefs = r; }));
    drones.get.mockResolvedValue(D2);
    const { result } = renderHook(() => useAppState(), { wrapper });
    const D3 = { ...D1, id: "d3", name: "Third" };
    act(() => { result.current.selectDrone(D3 as any); });
    await act(async () => { resolvePrefs({ selectedDroneId: "d2" }); });
    await act(async () => {});
    expect(result.current.selectedDrone).toEqual(D3);
    expect(readStoredSelectedDrone()).toEqual(D3);
  });

  it("preference lookup failures leave the selection alone", async () => {
    writeStoredSession({ user, isLoggedIn: true });
    localStorage.setItem("mouse_selected_drone", JSON.stringify(D1));
    prefs.get.mockRejectedValue(new Error("offline"));
    const { result } = renderHook(() => useAppState(), { wrapper });
    await act(async () => {});
    expect(result.current.selectedDrone).toEqual(D1);
    prefs.get.mockResolvedValue({ selectedDroneId: "gone" });
    drones.get.mockRejectedValue(new Error("404"));
    act(() => { window.dispatchEvent(new CustomEvent("session-change", { detail: { user, isLoggedIn: false } })); });
    act(() => { window.dispatchEvent(new CustomEvent("session-change", { detail: { user, isLoggedIn: true } })); });
    await act(async () => {});
    expect(result.current.selectedDrone).toEqual(D1);
  });
});

describe("TelemetryProvider", () => {
  it("shares the latest telemetry and relays the armed flag as arm-state-changed", () => {
    const arm = vi.fn();
    window.addEventListener("arm-state-changed", arm);
    const { result } = renderHook(() => useTelemetry(), { wrapper: ({ children }) => <TelemetryProvider>{children}</TelemetryProvider> });
    expect(result.current).toBeNull();
    act(() => { window.dispatchEvent(new CustomEvent("telemetry-update", { detail: { armed: true, altitude: 10 } })); });
    expect(result.current).toEqual({ armed: true, altitude: 10 });
    expect((arm.mock.calls[0][0] as CustomEvent).detail).toEqual({ armed: true });
    act(() => { window.dispatchEvent(new CustomEvent("telemetry-update", { detail: { altitude: 11 } })); });
    expect(arm).toHaveBeenCalledTimes(1); // no armed field: no arm event
    act(() => { window.dispatchEvent(new CustomEvent("telemetry-update", { detail: null })); });
    expect(result.current).toEqual({ altitude: 11 });
    window.removeEventListener("arm-state-changed", arm);
  });

  it("drops the previous drone's reading when another drone is selected, not when the same one is re-stored", () => {
    localStorage.setItem("mouse_selected_drone", JSON.stringify(D1));
    const { result } = renderHook(() => useTelemetry(), { wrapper: ({ children }) => <TelemetryProvider>{children}</TelemetryProvider> });
    act(() => { window.dispatchEvent(new CustomEvent("telemetry-update", { detail: { armed: true, altitude: 42 } })); });
    act(() => { window.dispatchEvent(new CustomEvent("drone-selected", { detail: { ...D1, name: "Alpha (renamed)" } })); });
    expect(result.current).toEqual({ armed: true, altitude: 42 });
    act(() => { window.dispatchEvent(new CustomEvent("drone-selected", { detail: D2 })); });
    expect(result.current).toBeNull();
    act(() => { window.dispatchEvent(new CustomEvent("telemetry-update", { detail: { altitude: 3 } })); });
    expect(result.current).toEqual({ altitude: 3 });
  });

  it("useTelemetry outside the provider is null", () => {
    const Probe = () => <span data-testid="t">{String(useTelemetry())}</span>;
    const { getByTestId } = render(<Probe />);
    expect(getByTestId("t").textContent).toBe("null");
  });
});
