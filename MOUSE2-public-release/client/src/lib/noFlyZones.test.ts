import { describe, expect, it } from "vitest";
import {
  haversineDistanceMeters,
  planRouteAvoidingNoFlyZones,
  segmentIntersectsNoFlyZones,
  type NoFlyPoint,
  type NoFlyZone,
} from "./noFlyZones";

const circle = (lat: number, lng: number, radius: number, extra: Partial<NoFlyZone> = {}): NoFlyZone => ({
  id: `c${lat},${lng}`, name: "circle", type: "circle", enabled: true, action: "warn", center: { lat, lng }, radius, ...extra,
});
const square = (lat: number, lng: number, half: number): NoFlyZone => ({
  id: "sq", name: "square", type: "polygon", enabled: true, action: "warn",
  points: [
    { lat: lat - half, lng: lng - half }, { lat: lat - half, lng: lng + half },
    { lat: lat + half, lng: lng + half }, { lat: lat + half, lng: lng - half },
  ],
});

const west = { lat: 29.7, lng: -95.41 };
const east = { lat: 29.7, lng: -95.39 };

function routeIsClear(route: NoFlyPoint[], zones: NoFlyZone[]) {
  return route.slice(1).every((p, i) => !segmentIntersectsNoFlyZones(route[i], p, zones));
}
function length(route: NoFlyPoint[]) {
  return route.slice(1).reduce((sum, p, i) => sum + haversineDistanceMeters(route[i], p), 0);
}

describe("haversineDistanceMeters", () => {
  it("matches the reference values used in MATHEMATICAL_VALIDATION.md", () => {
    expect(haversineDistanceMeters({ lat: 0, lng: 0 }, { lat: 0, lng: 1 })).toBeCloseTo(111194.93, 1);
    expect(haversineDistanceMeters({ lat: 60, lng: 0 }, { lat: 60, lng: 1 })).toBeCloseTo(55596.93, 1);
  });
});

describe("segmentIntersectsNoFlyZones", () => {
  it("sees a circle on the path and ignores one beside it or disabled", () => {
    expect(segmentIntersectsNoFlyZones(west, east, [circle(29.7, -95.4, 200)])).toBe(true);
    expect(segmentIntersectsNoFlyZones(west, east, [circle(29.71, -95.4, 200)])).toBe(false);
    expect(segmentIntersectsNoFlyZones(west, east, [circle(29.7, -95.4, 200, { enabled: false })])).toBe(false);
  });

  it("sees a polygon crossed by the path, or holding either end", () => {
    expect(segmentIntersectsNoFlyZones(west, east, [square(29.7, -95.4, 0.001)])).toBe(true);
    expect(segmentIntersectsNoFlyZones(west, { lat: 29.7, lng: -95.4 }, [square(29.7, -95.4, 0.001)])).toBe(true);
    expect(segmentIntersectsNoFlyZones(west, east, [square(29.71, -95.4, 0.001)])).toBe(false);
  });
});

describe("planRouteAvoidingNoFlyZones", () => {
  it("flies straight when nothing is in the way", () => {
    expect(planRouteAvoidingNoFlyZones(west, east, [circle(29.71, -95.4, 200)])).toEqual([west, east]);
    expect(planRouteAvoidingNoFlyZones(west, east, [])).toEqual([west, east]);
  });

  it("goes around a circle in the way, clear of it by the buffer, and not much longer than needed", () => {
    const zone = circle(29.7, -95.4, 200);
    const route = planRouteAvoidingNoFlyZones(west, east, [zone], { clearanceMeters: 35 });
    expect(route).not.toBeNull();
    expect(route![0]).toEqual(west);
    expect(route![route!.length - 1]).toEqual(east);
    expect(routeIsClear(route!, [zone])).toBe(true);
    // Every leg stays outside the circle grown by the 35 m buffer.
    expect(routeIsClear(route!, [circle(29.7, -95.4, 234)])).toBe(true);
    const direct = haversineDistanceMeters(west, east);
    expect(length(route!)).toBeGreaterThan(direct);
    expect(length(route!)).toBeLessThan(direct * 1.15);
  });

  it("goes around a polygon and around two zones in a row", () => {
    const sq = square(29.7, -95.4, 0.001);
    const r1 = planRouteAvoidingNoFlyZones(west, east, [sq]);
    expect(r1 && routeIsClear(r1, [sq])).toBe(true);

    const two = [circle(29.7, -95.404, 150), circle(29.7, -95.396, 150)];
    const r2 = planRouteAvoidingNoFlyZones(west, east, two);
    expect(r2 && routeIsClear(r2, two)).toBe(true);
  });

  it("refuses when the start or destination is inside a zone or its buffer", () => {
    expect(planRouteAvoidingNoFlyZones({ lat: 29.7, lng: -95.4 }, east, [circle(29.7, -95.4, 200)])).toBeNull();
    // 220 m west of the centre: outside the zone but inside its 35 m buffer, with the zone in the way.
    const nearEdge = { lat: 29.7, lng: -95.4 - 220 / (111_195 * Math.cos((29.7 * Math.PI) / 180)) };
    expect(planRouteAvoidingNoFlyZones(nearEdge, east, [circle(29.7, -95.4, 200)])).toBeNull();
    // Heading away from the zone needs no detour, so the buffer does not matter.
    expect(planRouteAvoidingNoFlyZones(nearEdge, west, [circle(29.7, -95.4, 200)])).toEqual([nearEdge, west]);
  });
});
