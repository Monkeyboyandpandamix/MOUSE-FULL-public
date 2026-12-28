import { useEffect, useRef } from "react";
import { useMap } from "react-leaflet";

/**
 * Keyboard access for a Leaflet map (WCAG 2.1.1).
 *
 * Leaflet already makes the map focusable and pans with the arrow keys and
 * zooms with +/-. This names the map for screen readers, says which keys do
 * what, and, when `onPlace` is given, lets Enter or Space do what a click
 * would: place a point at the map's centre, marked by a crosshair while the
 * map has keyboard focus.
 */
export function MapKeyboardAccess({
  label,
  onPlace,
  placeAction,
}: {
  label: string;
  onPlace?: (lat: number, lng: number) => void;
  /** What Enter does, e.g. "adds a waypoint". */
  placeAction?: string;
}) {
  const map = useMap();
  const onPlaceRef = useRef(onPlace);
  onPlaceRef.current = onPlace;
  const placing = Boolean(onPlace);

  useEffect(() => {
    const el = map.getContainer();
    const keys = "Arrow keys pan, plus and minus zoom";
    el.setAttribute(
      "aria-label",
      placing ? `${label}. ${keys}, Enter ${placeAction ?? "places a point"} at the centre crosshair.` : `${label}. ${keys}.`,
    );

    let crosshair: HTMLDivElement | null = null;
    if (placing) {
      crosshair = document.createElement("div");
      crosshair.className = "map-kbd-crosshair";
      crosshair.setAttribute("aria-hidden", "true");
      el.appendChild(crosshair);
    }

    const onKeyDown = (e: KeyboardEvent) => {
      // Only keys pressed on the map itself, not on a marker or control inside it.
      if (e.target !== el || !onPlaceRef.current) return;
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        const c = map.getCenter();
        onPlaceRef.current(c.lat, c.lng);
      }
    };
    el.addEventListener("keydown", onKeyDown);
    return () => {
      el.removeEventListener("keydown", onKeyDown);
      crosshair?.remove();
    };
  }, [map, label, placing, placeAction]);

  return null;
}
