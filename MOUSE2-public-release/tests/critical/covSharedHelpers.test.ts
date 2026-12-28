/**
 * Pure helpers in server/routes/shared.ts: the airspace normalisers and the
 * geometry behind the no-fly check that gates POST /api/missions/:id/start
 * (missionSegmentsIntersectZones), plus the shell-argument allowlists.
 */
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

let S: typeof import("../../server/routes/shared");

before(async () => {
  // shared.ts resolves DATA_DIR at import; keep it off the real one.
  process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "mouse-shared-"));
  S = await import("../../server/routes/shared");
});

// A 0.01-degree square near (29.70, -95.40).
const square = [
  { lat: 29.7, lng: -95.4 },
  { lat: 29.7, lng: -95.39 },
  { lat: 29.71, lng: -95.39 },
  { lat: 29.71, lng: -95.4 },
];
const inside = { lat: 29.705, lng: -95.395 };
const outsideW = { lat: 29.705, lng: -95.42 };
const outsideE = { lat: 29.705, lng: -95.37 };
const wp = (p: { lat: number; lng: number }) => ({ latitude: p.lat, longitude: p.lng });

test("point-in-polygon, segment and circle tests", () => {
  assert.equal(S.pointInPolygon(inside, square), true);
  assert.equal(S.pointInPolygon(outsideW, square), false);
  // A segment that passes through without an end point inside still intersects.
  assert.equal(S.segmentIntersectsPolygon(outsideW, outsideE, square), true);
  assert.equal(S.segmentIntersectsPolygon(outsideW, { lat: 29.72, lng: -95.42 }, square), false);
  // Collinear, touching segments.
  assert.equal(S.segmentsIntersect({ lat: 0, lng: 0 }, { lat: 0, lng: 2 }, { lat: 0, lng: 1 }, { lat: 0, lng: 3 }), true);
  assert.equal(S.segmentsIntersect({ lat: 0, lng: 0 }, { lat: 0, lng: 1 }, { lat: 0, lng: 2 }, { lat: 0, lng: 3 }), false);
  assert.equal(S.orientation({ lat: 0, lng: 0 }, { lat: 0, lng: 1 }, { lat: 0, lng: 2 }), 0);

  const c = { lat: 29.705, lng: -95.395 };
  assert.equal(S.segmentIntersectsCircle(outsideW, outsideE, c, 100), true);
  assert.equal(S.segmentIntersectsCircle({ lat: 29.8, lng: -95.42 }, { lat: 29.8, lng: -95.37 }, c, 100), false);
  // A degenerate segment is a point.
  assert.equal(S.segmentIntersectsCircle(c, c, c, 1), true);
  assert.equal(S.segmentIntersectsCircle(outsideW, outsideW, c, 100), false);

  const d = S.haversineDistanceMeters({ lat: 0, lng: 0 }, { lat: 0, lng: 1 });
  assert.ok(Math.abs(d - 111195) < 50, String(d));
});

test("bounding boxes", () => {
  assert.equal(S.parseBboxParam(null), null);
  assert.equal(S.parseBboxParam("1,2,3"), null);
  assert.equal(S.parseBboxParam("1,2,x,4"), null);
  assert.deepEqual(S.parseBboxParam(" -1, -2, 3, 4"), { minLng: -1, minLat: -2, maxLng: 3, maxLat: 4 });
  const b = S.zoneBbox(square);
  assert.deepEqual(b, { minLng: -95.4, minLat: 29.7, maxLng: -95.39, maxLat: 29.71 });
  assert.equal(S.bboxesOverlap(b, { minLng: -95.395, minLat: 29.705, maxLng: 0, maxLat: 40 }), true);
  assert.equal(S.bboxesOverlap(b, { minLng: 0, minLat: 0, maxLng: 1, maxLat: 1 }), false);
  const around = S.buildBoundingBoxFromCenter(0, 0, 1113.2);
  assert.ok(Math.abs(around.maxLat - 0.01) < 1e-9 && Math.abs(around.minLng + 0.01) < 1e-9);
  const ring = S.generateCirclePoints(10, 20, 1);
  assert.equal(ring.length, 32);
  for (const p of ring) assert.ok(Math.abs(S.haversineDistanceMeters({ lat: 10, lng: 20 }, p) - 1852) < 20);
  assert.equal(S.safeNumber("3.5"), 3.5);
  assert.equal(S.safeNumber("x"), null);
  assert.equal(S.safeNumber(Infinity), null);
});

test("mission no-fly check: crossings block, disabled and far zones do not", () => {
  const poly = { id: "p", name: "P", type: "polygon" as const, points: square };
  const circle = { id: "c", name: "C", type: "circle" as const, center: inside, radius: 200 };
  const off = { ...poly, id: "off", enabled: false };
  const far = { id: "far", name: "Far", type: "polygon" as const, points: square.map((p) => ({ lat: p.lat + 1, lng: p.lng })) };
  const untyped = { id: "u", name: "U", type: "custom" as const, points: square };
  const tooFew = { id: "few", name: "Few", type: "polygon" as const, points: square.slice(0, 2) };
  const blockers = S.missionSegmentsIntersectZones([wp(outsideW), wp(outsideE)], [poly, circle, off, far, untyped, tooFew]);
  assert.deepEqual(blockers.map((z) => z.id).sort(), ["c", "p", "u"]);
  assert.deepEqual(S.missionSegmentsIntersectZones([wp(outsideW), wp(outsideE)], []), []);
});

test("a one-waypoint mission inside a no-fly zone is blocked", () => {
  // Missions with one waypoint may start (missions.ts checks waypoints.length >= 1);
  // the route check must not need two of them to see the zone.
  const poly = { id: "p", name: "P", type: "polygon" as const, points: square };
  const circle = { id: "c", name: "C", type: "circle" as const, center: inside, radius: 50 };
  assert.deepEqual(S.missionSegmentsIntersectZones([wp(inside)], [poly, circle]).map((z) => z.id), ["p", "c"]);
  assert.deepEqual(S.missionSegmentsIntersectZones([wp(outsideW)], [poly, circle]), []);
  assert.deepEqual(S.missionSegmentsIntersectZones([], [poly]), []);
});

test("static GeoJSON zones: polygons and every part of a multipolygon", () => {
  const zones = S.normalizeStaticGeoJsonToZones(
    {
      features: [
        { properties: { FAA_ID: "R-1", NAME: "Range" }, geometry: { type: "Polygon", coordinates: [square.map((p) => [p.lng, p.lat])] } },
        {
          id: "M",
          properties: {},
          geometry: {
            type: "MultiPolygon",
            coordinates: [[square.map((p) => [p.lng, p.lat])], [square.map((p) => [p.lng + 1, p.lat])]],
          },
        },
        { properties: {}, geometry: { type: "Polygon", coordinates: [[[0, 0], [1, "x"], ["y", 1], [1]]] } },
        { properties: {} },
      ],
    },
    "SUA",
  );
  assert.deepEqual(zones.map((z) => z.id), ["R-1", "M", "M#2"]);
  assert.equal(zones[0].name, "SUA: Range");
  assert.equal(zones[1].name, "SUA: Restricted Area");
  assert.equal(zones[0].points!.length, 4);
  assert.deepEqual(S.normalizeStaticGeoJsonToZones(null, "x"), []);
});

test("provider airspace: only restricted kinds, polygons, circles and every multipolygon part", () => {
  const ring = (dx: number) => square.map((p) => [p.lng + dx, p.lat]);
  const zones = S.normalizeRestrictedZonesFromProvider({
    items: [
      { id: "a", name: "Danger Area D-1", geometry: { type: "Polygon", coordinates: [ring(0)] } },
      { id: "b", name: "Class C", type: "CTR", geometry: { type: "Polygon", coordinates: [ring(0)] } },
      { _id: "c", title: "TFR stadium", lat: 29.7, lon: -95.4, radius: 500 },
      { uuid: "d", designator: "R-2", category: "prohibited", center: { latitude: 1, longitude: 2 }, radiusMeters: 0 },
      { properties: { id: "e", name: "No-Fly park" }, geometry: { type: "MultiPolygon", coordinates: [[ring(0)], [ring(1)]] } },
      { id: "f", name: "restricted", geometry: { type: "Polygon", coordinates: [[[0, 0], [1, 1]]] } },
    ],
  });
  const ids = zones.map((z) => z.id);
  assert.ok(ids.includes("a"));
  assert.ok(!ids.includes("b"), "unrestricted airspace is not a no-fly zone");
  const c = zones.find((z) => z.id === "c")!;
  assert.equal(c.type, "circle");
  assert.deepEqual(c.center, { lat: 29.7, lng: -95.4 });
  assert.ok(!ids.includes("d"), "a zero radius has no area");
  assert.ok(!ids.includes("f"));
  // Both parts of the multipolygon are zones: a route through the second part is blocked.
  const parts = zones.filter((z) => String(z.id).startsWith("e"));
  assert.equal(parts.length, 2, `multipolygon parts: ${JSON.stringify(ids)}`);
  const secondPart = square.map((p) => ({ lat: p.lat, lng: p.lng + 1 }));
  const mid = { lat: 29.705, lng: -94.395 };
  assert.ok(S.pointInPolygon(mid, secondPart));
  const blockers = S.missionSegmentsIntersectZones([wp({ lat: 29.705, lng: -94.42 }), wp({ lat: 29.705, lng: -94.37 })], zones);
  assert.ok(blockers.some((z) => String(z.id).startsWith("e")));

  assert.deepEqual(S.normalizeRestrictedZonesFromProvider({ results: "nope" }), []);
  assert.equal(S.normalizeRestrictedZonesFromProvider({ features: [{ name: "Prohibited P-1", latitude: 1, longitude: 2, distance: 10 }] }).length, 1);
});

test("shell-argument allowlists reject metacharacters", () => {
  assert.equal(S.validateShellArg(" /dev/ttyUSB0 ", S.SAFE_PORT_DEVICE, "port"), "/dev/ttyUSB0");
  for (const bad of ["/dev/tty;rm -rf", "$(id)", "a`b`", "a b"]) {
    assert.throws(() => S.validateShellArg(bad, S.SAFE_PORT_DEVICE, "port"), /disallowed/);
  }
  assert.throws(() => S.validateShellArg("a".repeat(300), S.SAFE_HOST, "host"), /too long/);
  assert.equal(S.allowlistShellArg("caster.example.com", "host"), "caster.example.com");
  assert.equal(S.allowlistShellArg("", "user"), "", "anonymous NTRIP");
  assert.throws(() => S.allowlistShellArg("pa ss", "pass"));
  assert.throws(() => S.allowlistShellArg("x;y", "pass"));
  assert.throws(() => S.allowlistShellArg("host|nc", "host"));
  assert.throws(() => S.allowlistShellArg("a".repeat(513), "conn"));
  assert.equal(S.allowlistShellArg("udp:127.0.0.1:14550,57600", "conn"), "udp:127.0.0.1:14550,57600");
});

test("RTK profiles are redacted for API responses", () => {
  const p = { id: "1", name: "n", host: "h", port: 2101, mountpoint: "m", username: "u", password: "s3cret", createdAt: "", updatedAt: "" };
  const r = S.redactRtkProfile(p);
  assert.equal(r.password, "[REDACTED]");
  assert.equal(p.password, "s3cret", "the stored profile is not modified");
  const st = S.redactRtkState({ ...S.rtkNtripState, command: "str2str -in ntrip://u:s3cret@h:2101/m" });
  assert.equal(st.command.includes("s3cret"), false);
});

test("command leases expire and are shared by equivalent link spellings", () => {
  S.commandLeases.clear();
  S.acquireCommandLease("udp:127.0.0.1:14550", "u1", "One");
  assert.equal(S.getCommandLease("udpin:127.0.0.1:14550")?.userId, "u1");
  assert.equal(S.getCommandLease("udpout:127.0.0.1:14550"), null, "a different link");
  S.acquireCommandLease("tcp:localhost:5760", "u2", "Two");
  assert.equal(S.getCommandLease("tcp:127.0.0.1:5760")?.userId, "u2");
  assert.equal(S.commandLeases.size, 2);
  // Expired leases are dropped on read.
  for (const lease of S.commandLeases.values()) lease.acquiredAt = Date.now() - S.COMMAND_LEASE_TTL_MS - 1;
  assert.equal(S.getCommandLease("udp:127.0.0.1:14550"), null);
  assert.equal(S.getCommandLease("tcp:127.0.0.1:5760"), null);
  assert.equal(S.commandLeases.size, 0);
  assert.equal(S.getCommandLease(""), null);
  S.acquireCommandLease("", "u3", "Three");
  assert.equal(S.commandLeases.size, 0, "no lease without a link");
});

test("generated session tokens are 256-bit hex", () => {
  const a = S.generateSessionToken();
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.notEqual(a, S.generateSessionToken());
});
