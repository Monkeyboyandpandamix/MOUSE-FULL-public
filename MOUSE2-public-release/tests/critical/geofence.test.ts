import test, { mock } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "mouse-geo-"));

const geo = await import("../../server/services/geofenceEnforcer");
const { storage } = await import("../../server/storage");
const { haversine, pointInPolygon, evaluateZone, normalizeZones } = geo.__geofenceTestables as any;

const near = (a: number, b: number, tol: number) => assert.ok(Math.abs(a - b) <= tol, `${a} != ${b} ± ${tol}`);

test("haversine matches reference values (R = 6 371 000 m)", () => {
  near(haversine({ lat: 0, lng: 0 }, { lat: 0, lng: 1 }), 111194.93, 0.05);
  near(haversine({ lat: 0, lng: 0 }, { lat: 1, lng: 0 }), 111194.93, 0.05);
  near(haversine({ lat: 60, lng: 0 }, { lat: 60, lng: 1 }), 55596.93, 0.05); // great circle, slightly < cos(60°)·111194.93
  assert.equal(haversine({ lat: 29.7, lng: -95.4 }, { lat: 29.7, lng: -95.4 }), 0);
});

test("pointInPolygon: inside, outside, concave", () => {
  const square = [{ lat: 0, lng: 0 }, { lat: 0, lng: 1 }, { lat: 1, lng: 1 }, { lat: 1, lng: 0 }];
  assert.equal(pointInPolygon({ lat: 0.5, lng: 0.5 }, square), true);
  assert.equal(pointInPolygon({ lat: 1.5, lng: 0.5 }, square), false);
  const ushape = [
    { lat: 0, lng: 0 }, { lat: 0, lng: 3 }, { lat: 3, lng: 3 }, { lat: 3, lng: 2 },
    { lat: 1, lng: 2 }, { lat: 1, lng: 1 }, { lat: 3, lng: 1 }, { lat: 3, lng: 0 },
  ];
  assert.equal(pointInPolygon({ lat: 2, lng: 1.5 }, ushape), false, "notch is outside");
  assert.equal(pointInPolygon({ lat: 2, lng: 0.5 }, ushape), true);
});

test("evaluateZone: inclusion breach, altitude floor/ceiling, NaN fails safe", () => {
  const [zone] = normalizeZones([
    { type: "circle", center: { lat: 0, lng: 0 }, radius: 100, minAltitude: 5, maxAltitude: 120, action: "land" },
  ]);
  assert.equal(evaluateZone({ lat: 0, lng: 0, altitude: 50 }, zone), null);
  assert.equal(evaluateZone({ lat: 0.01, lng: 0, altitude: 50 }, zone).reason, "outside_inclusion");
  assert.equal(evaluateZone({ lat: 0, lng: 0, altitude: 2 }, zone).reason, "altitude_floor");
  assert.equal(evaluateZone({ lat: 0, lng: 0, altitude: 130 }, zone).reason, "altitude_ceiling");
  assert.equal(evaluateZone({ lat: NaN, lng: 0 }, zone).reason, "outside_inclusion", "NaN position must breach");
});

test("normalizeZones: unknown action fails safe to RTL; bad zones dropped", () => {
  const zones = normalizeZones([
    { type: "circle", center: { lat: 0, lng: 0 }, radius: 50, action: "explode" },
    { type: "circle", center: { lat: 0, lng: 0 }, radius: -5 },
    { type: "circle", center: { lat: 0, lng: 0 }, radius: 50, action: "WARN" },
    null,
  ]);
  assert.equal(zones.length, 2);
  assert.equal(zones[0].action, "rtl");
  assert.equal(zones[1].action, "warn");
});

test("AUD-SAF-001: dispatch uses the CLI's real sub-command syntax", () => {
  const args = geo.buildDispatchArgs("/x/mavlink_vehicle_control.py", "udpout:127.0.0.1:14550", "rtl");
  assert.deepEqual(args, ["/x/mavlink_vehicle_control.py", "action", "--connection", "udpout:127.0.0.1:14550", "--action", "rtl", "--timeout", "8"]);
});

async function runBreach(dispatchResult: any, canDispatchActions = true) {
  geo.clearAllGeofenceState();
  const events: Array<[string, any]> = [];
  const calls: any[] = [];
  geo.__setGeofenceDispatcherForTests(async (conn, action) => {
    calls.push([conn, action]);
    return dispatchResult;
  });
  const getDrone = mock.method(storage as any, "getDrone", async () => ({
    id: "d1",
    connectionString: "udpout:127.0.0.1:14550",
    geofenceEnabled: true,
    geofenceData: [{ type: "circle", center: { lat: 0, lng: 0 }, radius: 100, action: "rtl" }],
  }));
  try {
    await geo.enforceGeofence({
      droneId: "d1",
      position: { lat: 0.01, lng: 0 },
      broadcast: (t, d) => events.push([t, d]),
      canDispatchActions,
    });
    await new Promise((r) => setImmediate(r));
  } finally {
    getDrone.mock.restore();
    geo.__setGeofenceDispatcherForTests(null);
  }
  return { events, calls };
}

test("breach with authority: RTL dispatched and vehicle confirmation reported", async () => {
  const { events, calls } = await runBreach({ ok: true, ack: 0, ackName: "MODE_CONFIRMED" });
  assert.deepEqual(calls, [["udpout:127.0.0.1:14550", "rtl"]]);
  const breach = events.find(([t]) => t === "geofence_breach")![1];
  assert.equal(breach.dispatched, true);
  const result = events.find(([t]) => t === "geofence_action_result")![1];
  assert.equal(result.confirmed, true);
});

test("breach where vehicle rejects RTL is reported as NOT confirmed", async () => {
  const { events } = await runBreach({ ok: false, ack: null, ackName: "MODE_NOT_CONFIRMED", error: "x" });
  const result = events.find(([t]) => t === "geofence_action_result")![1];
  assert.equal(result.confirmed, false);
});

test("breach without authority is advisory only: nothing dispatched", async () => {
  const { events, calls } = await runBreach({ ok: true, ack: 0 }, false);
  assert.equal(calls.length, 0);
  const breach = events.find(([t]) => t === "geofence_breach")![1];
  assert.equal(breach.dispatched, false);
  assert.equal(breach.authorized, false);
});

// ---------- RI-S7: zone semantics ----------
const { evaluateZones } = geo.__geofenceTestables as any;
const circle = (lat: number, lng: number, radius: number, extra: any = {}) => ({ type: "circle", center: { lat, lng }, radius, action: "rtl", ...extra });

test("RI-S7: several inclusion zones form a union", () => {
  const zones = normalizeZones([circle(0, 0, 200), circle(0, 0.01, 200)]);
  assert.equal(evaluateZones({ lat: 0, lng: 0, altitude: 10 }, zones), null, "inside the first zone only");
  assert.equal(evaluateZones({ lat: 0, lng: 0.01, altitude: 10 }, zones), null, "inside the second zone only");
  assert.equal(evaluateZones({ lat: 0.01, lng: 0.005 }, zones).reason, "outside_inclusion");
});

test("RI-S7: altitude band applies per containing zone", () => {
  const zones = normalizeZones([circle(0, 0, 200, { maxAltitude: 50 }), circle(0, 0.001, 200, { maxAltitude: 120 })]);
  assert.equal(evaluateZones({ lat: 0, lng: 0.0005, altitude: 100 }, zones), null, "the overlapping taller zone allows 100 m");
  assert.equal(evaluateZones({ lat: 0, lng: -0.0015, altitude: 100 }, zones).reason, "altitude_ceiling");
});

test("RI-S7: exclusion zones breach when inside, optionally within their altitude band", () => {
  const zones = normalizeZones([
    circle(0, 0, 1000),
    circle(0, 0.002, 100, { kind: "exclusion", action: "land", maxAltitude: 60 }),
  ]);
  assert.equal(zones[1].kind, "exclusion");
  const r = evaluateZones({ lat: 0, lng: 0.002, altitude: 30 }, zones);
  assert.equal(r.reason, "inside_exclusion");
  assert.equal(r.zone.action, "land");
  assert.equal(evaluateZones({ lat: 0, lng: 0.002, altitude: 90 }, zones), null, "above the no-fly volume");
  assert.equal(evaluateZones({ lat: 0, lng: 0.004, altitude: 30 }, zones), null);
  // Exclusion-only configurations do not make the rest of the world a breach.
  const only = normalizeZones([circle(0, 0, 100, { exclusion: true })]);
  assert.equal(evaluateZones({ lat: 1, lng: 1 }, only), null);
  assert.equal(evaluateZones({ lat: 0, lng: 0 }, only).reason, "inside_exclusion");
});

test("RI-S7: the most severe action wins when several zones are breached", () => {
  const zones = normalizeZones([circle(1, 1, 50, { action: "warn" }), circle(0, 0, 100, { kind: "exclusion", action: "land" })]);
  assert.equal(evaluateZones({ lat: 0, lng: 0 }, zones).zone.action, "land");
});

test("RI-S7: hover dispatches a position hold; warn dispatches nothing", async () => {
  for (const [action, expected] of [["hover", "hold"], ["warn", null], ["land", "land"]] as const) {
    geo.clearAllGeofenceState();
    const calls: any[] = [];
    geo.__setGeofenceDispatcherForTests(async (_c, a) => (calls.push(a), { ok: true, ack: 0 }));
    const getDrone = mock.method(storage as any, "getDrone", async () => ({
      id: "d2",
      connectionString: "udpout:127.0.0.1:14550",
      geofenceEnabled: true,
      geofenceData: [circle(0, 0, 100, { action })],
    }));
    try {
      await geo.enforceGeofence({ droneId: "d2", position: { lat: 0.01, lng: 0 }, broadcast: () => {}, canDispatchActions: true });
    } finally {
      getDrone.mock.restore();
      geo.__setGeofenceDispatcherForTests(null);
    }
    assert.deepEqual(calls, expected ? [expected] : [], action);
  }
});

test("RI-S7: buildDispatchArgs passes hold through", () => {
  assert.deepEqual(geo.buildDispatchArgs("s.py", "udpout:127.0.0.1:14550", "hold").slice(-3), ["hold", "--timeout", "8"]);
});

test("fence altitude comes from relativeAltitude, never AMSL altitude (found in SITL)", async () => {
  const { fenceAltitudeFromLog } = await import("../../server/services/geofenceEnforcer");
  assert.equal(fenceAltitudeFromLog({ relativeAltitude: 15, altitude: 599.2 } as any), 15);
  assert.equal(fenceAltitudeFromLog({ altitude: 599.2 } as any), null, "no relative altitude: bands skipped, not AMSL");
  assert.equal(fenceAltitudeFromLog({ relativeAltitude: "abc" } as any), null);
  assert.equal(fenceAltitudeFromLog({ relativeAltitude: 0 } as any), 0);
});

test("an empty or cleared altitude field is no limit, not a 0 m limit", () => {
  const { evaluateZones } = geo.__geofenceTestables as any;
  // The panel stores NaN (JSON null) when Max/Min Alt is cleared; forms may send "".
  for (const blank of [null, "", undefined, "  ", true, false]) {
    const [z] = normalizeZones([{ type: "circle", center: { lat: 29.7, lng: -95.4 }, radius: 500, maxAltitude: blank, minAltitude: blank, action: "rtl" }]);
    assert.equal(z.altitudeMax, null, `maxAltitude ${JSON.stringify(blank)}`);
    assert.equal(z.altitudeMin, null, `minAltitude ${JSON.stringify(blank)}`);
    // Inside the circle at 40 m: no breach.
    assert.equal(evaluateZones({ lat: 29.7, lng: -95.4, altitude: 40 }, [z]), null, `blank ${JSON.stringify(blank)} made a breach`);
  }
  const [z] = normalizeZones([{ type: "circle", center: { lat: 29.7, lng: -95.4 }, radius: "500", maxAltitude: "60", minAltitude: 0 }]);
  assert.equal(z.altitudeMax, 60);
  assert.equal(z.altitudeMin, 0);
  assert.equal(z.radiusMeters, 500);
});
