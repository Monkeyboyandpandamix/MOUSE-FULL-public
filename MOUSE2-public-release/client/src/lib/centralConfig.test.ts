import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { apiFetch } = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock("./api", () => ({ apiFetch }));

import {
  MIRROR_DEBOUNCE_MS,
  centralKeyForLegacy,
  installAppConfigBridge,
  installLocalStorageMirror,
  mirrorToCentralConfig,
} from "./centralConfig";

const puts = () =>
  apiFetch.mock.calls.map(([url, init]) => ({ url, value: JSON.parse(String(init.body)).value }));

beforeAll(() => {
  installLocalStorageMirror();
  installAppConfigBridge();
});
beforeEach(() => {
  vi.useFakeTimers();
  apiFetch.mockReset().mockResolvedValue({ success: true });
  localStorage.clear();
});
afterEach(() => {
  vi.runOnlyPendingTimers();
  vi.useRealTimers();
});

describe("mirrorToCentralConfig", () => {
  it("sends the LAST value of a burst once the writes stop", () => {
    mirrorToCentralConfig("inputs.settings", JSON.stringify({ gamepadDevice: "none" }));
    vi.advanceTimersByTime(MIRROR_DEBOUNCE_MS / 2);
    mirrorToCentralConfig("inputs.settings", JSON.stringify({ gamepadDevice: "enabled" }));
    expect(apiFetch).not.toHaveBeenCalled();
    vi.advanceTimersByTime(MIRROR_DEBOUNCE_MS);
    expect(puts()).toEqual([{ url: "/api/app-config/inputs.settings", value: { gamepadDevice: "enabled" } }]);
  });

  it("keys are debounced separately", () => {
    mirrorToCentralConfig("ui.theme", "dark");
    mirrorToCentralConfig("navigation.gpsDeniedConfig", JSON.stringify({ enabled: true }));
    vi.advanceTimersByTime(MIRROR_DEBOUNCE_MS);
    expect(puts()).toEqual(
      expect.arrayContaining([
        { url: "/api/app-config/ui.theme", value: "dark" },
        { url: "/api/app-config/navigation.gpsDeniedConfig", value: { enabled: true } },
      ]),
    );
  });
});

describe("localStorage mirror", () => {
  it("mirrors a registered key", () => {
    localStorage.setItem("mouse_input_settings", JSON.stringify({ gamepadDevice: "enabled" }));
    vi.advanceTimersByTime(MIRROR_DEBOUNCE_MS);
    expect(puts()).toEqual([{ url: "/api/app-config/inputs.settings", value: { gamepadDevice: "enabled" } }]);
  });

  it("keeps the map centre in this browser (each operator's own view)", () => {
    localStorage.setItem("mouse_map_center", JSON.stringify({ lat: 1, lng: 2, zoom: 12 }));
    vi.advanceTimersByTime(MIRROR_DEBOUNCE_MS);
    expect(apiFetch).not.toHaveBeenCalled();
    expect(centralKeyForLegacy("mouse_map_center")).toBeNull();
  });
});

describe("app-config bridge", () => {
  const update = (key: string, value: unknown) =>
    window.dispatchEvent(new CustomEvent("app-config-updated", { detail: { key, value } }));

  it("stores another client's value without echoing it back", () => {
    update("ui.guiTabs", [{ id: "map", visible: true }]);
    expect(JSON.parse(localStorage.getItem("mouse_gui_tabs")!)).toEqual([{ id: "map", visible: true }]);
    vi.advanceTimersByTime(MIRROR_DEBOUNCE_MS);
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it("a cleared (null) value removes the key instead of storing the text \"null\"", () => {
    localStorage.setItem("mouse_gui_tabs", "[]");
    update("ui.guiTabs", null);
    expect(localStorage.getItem("mouse_gui_tabs")).toBeNull();
  });

  it("ignores another operator's map centre", () => {
    update("navigation.mapCenter", { lat: 9, lng: 9, zoom: 3 });
    expect(localStorage.getItem("mouse_map_center")).toBeNull();
  });
});
