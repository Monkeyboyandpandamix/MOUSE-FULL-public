import { describe, expect, it } from "vitest";
import { areaPattern, corridorPattern, type LatLng } from "./missionPatterns";

const M = 111320;
/** Local metres (east, north) of `p` relative to `ref`. */
const enu = (ref: LatLng, p: LatLng) => ({
  east: (p.lng - ref.lng) * M * Math.cos((ref.lat * Math.PI) / 180),
  north: (p.lat - ref.lat) * M,
});

describe("areaPattern (lawnmower / grid)", () => {
  const home = { lat: 29.72, lng: -95.4 };

  it("keeps every lane inside the requested rectangle, whatever the spacing", () => {
    for (const [width, height, spacing] of [[100, 60, 30], [180, 120, 30], [95, 40, 20], [50, 50, 7]]) {
      for (const grid of [false, true]) {
        const pts = areaPattern({ home, width, height, spacing, heading: 0, grid });
        for (const p of pts) {
          const { east, north } = enu(home, p);
          expect(Math.abs(east), `east ${east} for ${width}x${height}/${spacing}`).toBeLessThanOrEqual(width / 2 + 0.01);
          expect(Math.abs(north), `north ${north} for ${width}x${height}/${spacing}`).toBeLessThanOrEqual(height / 2 + 0.01);
        }
      }
    }
  });

  it("covers both edges, with lanes no further apart than requested", () => {
    const pts = areaPattern({ home, width: 100, height: 60, spacing: 30, heading: 0 });
    const xs = [...new Set(pts.map((p) => Math.round(enu(home, p).east * 100) / 100))].sort((a, b) => a - b);
    expect(xs[0]).toBeCloseTo(-50, 1);
    expect(xs[xs.length - 1]).toBeCloseTo(50, 1);
    for (let i = 1; i < xs.length; i++) expect(xs[i] - xs[i - 1]).toBeLessThanOrEqual(30 + 0.01);
  });

  it("grid cross lanes run across the same rectangle, perpendicular to the main lanes", () => {
    const main = areaPattern({ home, width: 100, height: 60, spacing: 30, heading: 0 });
    const all = areaPattern({ home, width: 100, height: 60, spacing: 30, heading: 0, grid: true });
    const cross = all.slice(main.length).map((p) => enu(home, p));
    expect(cross.length).toBeGreaterThan(0);
    for (let i = 0; i < cross.length; i += 2) {
      expect(cross[i].north).toBeCloseTo(cross[i + 1].north, 3); // east-west line
      expect(Math.abs(cross[i].east - cross[i + 1].east)).toBeCloseTo(100, 1); // full width
    }
  });

  it("rotates the whole pattern with the heading", () => {
    const pts = areaPattern({ home, width: 100, height: 60, spacing: 30, heading: 90 });
    for (const p of pts) {
      const { east, north } = enu(home, p);
      expect(Math.abs(east)).toBeLessThanOrEqual(30 + 0.01);
      expect(Math.abs(north)).toBeLessThanOrEqual(50 + 0.01);
    }
  });

  it("treats the heading as a compass heading (clockwise from north)", () => {
    const pts = areaPattern({ home, width: 40, height: 100, spacing: 20, heading: 45 });
    const a = enu(home, pts[0]);
    const b = enu(home, pts[1]);
    // The first lane runs from its south-west end to its north-east end.
    expect(b.east - a.east).toBeGreaterThan(0);
    expect(b.north - a.north).toBeGreaterThan(0);
    expect(b.east - a.east).toBeCloseTo(b.north - a.north, 1);
  });

  it("alternates direction lane by lane", () => {
    const pts = areaPattern({ home, width: 60, height: 40, spacing: 20, heading: 0 });
    const n = pts.map((p) => Math.round(enu(home, p).north));
    expect(n.slice(0, 6)).toEqual([-20, 20, 20, -20, -20, 20]);
  });
});

describe("corridorPattern", () => {
  it("offsets each leg perpendicular to it by half the width, in metres, at any latitude", () => {
    for (const lat of [0, 45, 60]) {
      const a = { lat, lng: 10 };
      // A leg 100 m east and 100 m north of a (north-east in metres).
      const b = { lat: lat + 100 / M, lng: 10 + 100 / (M * Math.cos((lat * Math.PI) / 180)) };
      const [left, right] = corridorPattern([a, b], 40);
      for (const side of [left, right]) {
        const o = enu(a, side);
        expect(Math.hypot(o.east, o.north), `distance at lat ${lat}`).toBeCloseTo(20, 1);
        // Perpendicular to the leg direction (1, 1): dot product zero.
        expect(o.east + o.north, `perpendicular at lat ${lat}`).toBeCloseTo(0, 1);
      }
    }
  });

  it("ends at the route's last point", () => {
    const route = [{ lat: 1, lng: 1 }, { lat: 1.001, lng: 1 }, { lat: 1.002, lng: 1.001 }];
    const out = corridorPattern(route, 30);
    expect(out).toHaveLength(5);
    expect(out[out.length - 1]).toEqual(route[2]);
  });
});
