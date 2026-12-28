/**
 * Survey pattern generators used by the Mission Planning panel
 * (lawnmower, grid, corridor). Pure functions so they can be tested.
 *
 * Offsets are computed in local metres (east/north) around a reference point
 * and converted with a spherical approximation; fine for survey areas of a few
 * kilometres.
 */
export type LatLng = { lat: number; lng: number };

const M_PER_DEG_LAT = 111320;
const metersToLat = (m: number) => m / M_PER_DEG_LAT;
const metersToLng = (m: number, atLat: number) => m / (M_PER_DEG_LAT * Math.cos((atLat * Math.PI) / 180));

/**
 * Rotates a local (east, north) offset clockwise by `headingDeg`, the compass
 * convention: with heading 45 a lane that ran north runs north-east. (It used
 * to turn counter-clockwise, so 45 gave north-west lanes.)
 */
export function rotateOffsetMeters(east: number, north: number, headingDeg: number) {
  const rad = (-headingDeg * Math.PI) / 180;
  return { east: east * Math.cos(rad) - north * Math.sin(rad), north: east * Math.sin(rad) + north * Math.cos(rad) };
}

const offset = (home: LatLng, east: number, north: number): LatLng => ({
  lat: home.lat + metersToLat(north),
  lng: home.lng + metersToLng(east, home.lat),
});

export interface AreaPatternOptions {
  home: LatLng;
  width: number;
  height: number;
  spacing: number;
  heading: number;
  grid?: boolean;
}

/**
 * Back-and-forth lanes over a width x height rectangle centred on `home`
 * (a cross-hatch as well when `grid`).
 */
export function areaPattern({ home, width, height, spacing, heading, grid = false }: AreaPatternOptions): LatLng[] {
  const out: LatLng[] = [];
  const xStart = -width / 2;
  const yStart = -height / 2;
  // Lanes are spread evenly from one edge to the other, never further apart
  // than `spacing`. They used to be stepped by `spacing` from the left edge, so
  // when the width was not a multiple of it the last lane lay outside the area
  // (100 m wide, 30 m spacing: a lane at +70 m).
  const lanes = Math.max(2, Math.ceil(width / spacing));
  const step = width / lanes;
  for (let i = 0; i <= lanes; i++) {
    const x = xStart + i * step;
    const up = i % 2 === 0;
    const p1 = rotateOffsetMeters(x, up ? yStart : yStart + height, heading);
    const p2 = rotateOffsetMeters(x, up ? yStart + height : yStart, heading);
    out.push(offset(home, p1.east, p1.north), offset(home, p2.east, p2.north));
  }
  if (grid) {
    // Cross lanes run east-west across the same rectangle (same frame, not
    // rotated a further 90 degrees).
    const crossLanes = Math.max(2, Math.ceil(height / spacing));
    const crossStep = height / crossLanes;
    for (let i = 0; i <= crossLanes; i++) {
      const y = yStart + i * crossStep;
      const left = i % 2 === 0;
      const p1 = rotateOffsetMeters(left ? xStart : -xStart, y, heading);
      const p2 = rotateOffsetMeters(left ? -xStart : xStart, y, heading);
      out.push(offset(home, p1.east, p1.north), offset(home, p2.east, p2.north));
    }
  }
  return out;
}

/** Points either side of each leg of a route, `corridorWidth` apart, then the last point. */
export function corridorPattern(route: LatLng[], corridorWidth: number): LatLng[] {
  const out: LatLng[] = [];
  const half = corridorWidth / 2;
  for (let i = 0; i < route.length - 1; i++) {
    const a = route[i];
    const b = route[i + 1];
    // Leg direction in metres. It used to be taken in raw degrees, where a
    // degree of longitude is shorter than a degree of latitude away from the
    // equator, so the corridor edges were skewed and the wrong width.
    const east = (b.lng - a.lng) * M_PER_DEG_LAT * Math.cos((a.lat * Math.PI) / 180);
    const north = (b.lat - a.lat) * M_PER_DEG_LAT;
    const mag = Math.hypot(east, north) || 1;
    const left = { east: (-north / mag) * half, north: (east / mag) * half };
    out.push(offset(a, left.east, left.north), offset(a, -left.east, -left.north));
  }
  if (route.length) out.push({ ...route[route.length - 1] });
  return out;
}
