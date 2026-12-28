import { describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MapContainer } from "react-leaflet";
import { MapKeyboardAccess } from "./MapKeyboardAccess";

function renderMap(props: Parameters<typeof MapKeyboardAccess>[0]) {
  const utils = render(
    <MapContainer center={[29.7174, -95.4018]} zoom={15} style={{ width: 400, height: 300 }}>
      <MapKeyboardAccess {...props} />
    </MapContainer>,
  );
  return { ...utils, map: utils.container.querySelector(".leaflet-container") as HTMLElement };
}

describe("MapKeyboardAccess", () => {
  it("names a view-only map and its keys, with no crosshair", () => {
    const { map } = renderMap({ label: "Flight log map" });
    expect(map).toHaveAttribute("aria-label", "Flight log map. Arrow keys pan, plus and minus zoom.");
    expect(map.querySelector(".map-kbd-crosshair")).toBeNull();
  });

  it("places a point at the centre with Enter or Space, and says so", async () => {
    const onPlace = vi.fn();
    const user = userEvent.setup();
    const { map } = renderMap({ label: "Mission map", onPlace, placeAction: "adds a waypoint" });
    expect(map.getAttribute("aria-label")).toBe(
      "Mission map. Arrow keys pan, plus and minus zoom, Enter adds a waypoint at the centre crosshair.",
    );
    expect(map.querySelector(".map-kbd-crosshair")).toHaveAttribute("aria-hidden", "true");

    map.focus();
    await user.keyboard("{Enter} x");
    expect(onPlace).toHaveBeenCalledTimes(2);
    const [lat, lng] = onPlace.mock.calls[0];
    expect(lat).toBeCloseTo(29.7174, 4);
    expect(lng).toBeCloseTo(-95.4018, 4);
  });

  it("ignores keys pressed on something inside the map, and cleans up on unmount", async () => {
    const onPlace = vi.fn();
    const user = userEvent.setup();
    const { map, unmount } = renderMap({ label: "Geofence map", onPlace });
    const inner = document.createElement("button");
    map.appendChild(inner);
    inner.focus();
    await user.keyboard("{Enter}");
    expect(onPlace).not.toHaveBeenCalled();
    unmount();
    expect(document.querySelector(".map-kbd-crosshair")).toBeNull();
  });
});
