/**
 * GEOFENCE-SYNC: GET/PUT /api/geofences/:droneId (server/routes/geofences.ts),
 * the store the Geofencing panel saves to and the server geofence enforcer
 * reads (drone.geofenceData / drone.geofenceEnabled), over HTTP through the
 * real app. Passwords are random per run and never printed.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { useRouteHarness } from "./support/routeHarness";
import { storedZones, MAX_GEOFENCE_ZONES } from "../../server/routes/geofences";

const h = useRouteHarness();

const polygon = (id: string, o: Record<string, unknown> = {}) => ({
  id,
  name: `Zone ${id}`,
  type: "polygon",
  enabled: true,
  action: "rtl",
  kind: "inclusion",
  points: [{ lat: 29.7, lng: -95.4 }, { lat: 29.7, lng: -95.39 }, { lat: 29.71, lng: -95.39 }],
  ...o,
});

async function newDrone(): Promise<string> {
  const r = await h.call("POST", "/api/drones", {
    role: "admin",
    body: { name: "Quad", callsign: `G-${randomBytes(3).toString("hex")}`, connectionString: "tcp:127.0.0.1:5760" },
  });
  assert.equal(r.status, 200, r.text);
  return String(r.json.id);
}

test("a new drone has no zones; saved zones come back and reach the drone record", async () => {
  const id = await newDrone();
  const empty = await h.call("GET", `/api/geofences/${id}`, { role: "viewer" });
  assert.equal(empty.status, 200, empty.text);
  assert.deepEqual(empty.json.zones, []);
  assert.equal(empty.json.enabled, false);

  const zones = [polygon("a"), { id: "c", name: "Ring", type: "circle", center: { lat: 29.7, lng: -95.4 }, radius: 150, kind: "exclusion", action: "land" }];
  const put = await h.call("PUT", `/api/geofences/${id}`, { role: "operator", body: { zones } });
  assert.equal(put.status, 200, put.text);
  assert.equal(put.json.enabled, true, "enabled follows the zones when not given");
  assert.equal(put.json.zones.length, 2);
  assert.equal(put.json.zones[1].enabled, true, "defaults are filled in");

  const back = await h.call("GET", `/api/geofences/${id}`, { role: "viewer" });
  assert.deepEqual(back.json.zones, put.json.zones);

  // The enforcer reads the drone row, so the row must carry them.
  const drone = await h.call("GET", `/api/drones/${id}`, { role: "operator" });
  assert.equal(drone.status, 200, drone.text);
  assert.equal(drone.json.geofenceEnabled, true);
  assert.deepEqual(storedZones(drone.json.geofenceData), put.json.zones);

  const off = await h.call("PUT", `/api/geofences/${id}`, { role: "operator", body: { zones, enabled: false } });
  assert.equal(off.json.enabled, false);
  const cleared = await h.call("PUT", `/api/geofences/${id}`, { role: "operator", body: { zones: [] } });
  assert.equal(cleared.status, 200, cleared.text);
  assert.equal(cleared.json.enabled, false);
  assert.deepEqual((await h.call("GET", `/api/geofences/${id}`, { role: "viewer" })).json.zones, []);
});

test("a zone the enforcer could not use is refused, and nothing is saved", async () => {
  const id = await newDrone();
  await h.call("PUT", `/api/geofences/${id}`, { role: "operator", body: { zones: [polygon("keep")] } });
  const bad: Array<[unknown, RegExp]> = [
    [[polygon("p", { points: [{ lat: 1, lng: 1 }, { lat: 1, lng: 2 }] })], /at least 3/i],
    [[{ id: "c", name: "Ring", type: "circle", radius: 100 }], /center/i],
    [[{ id: "c", name: "Ring", type: "circle", center: { lat: 1, lng: 1 }, radius: 0 }], /./],
    [[polygon("p", { minAltitude: 100, maxAltitude: 50 })], /altitude/i],
    [[polygon("p", { points: [{ lat: 95, lng: 1 }, { lat: 1, lng: 2 }, { lat: 2, lng: 2 }] })], /./],
    [[polygon("p", { action: "explode" })], /./],
    [[polygon("dup"), polygon("dup")], /Duplicate zone id: dup/],
    [Array.from({ length: MAX_GEOFENCE_ZONES + 1 }, (_, i) => polygon(`z${i}`)), /./],
    ["not a list", /./],
  ];
  for (const [zones, msg] of bad) {
    const r = await h.call("PUT", `/api/geofences/${id}`, { role: "operator", body: { zones } });
    assert.equal(r.status, 400, `${JSON.stringify(zones).slice(0, 80)}: ${r.text.slice(0, 200)}`);
    assert.equal(r.json.success, false);
    assert.match(r.json.error, msg);
  }
  const still = await h.call("GET", `/api/geofences/${id}`, { role: "viewer" });
  assert.deepEqual(still.json.zones.map((z: { id: string }) => z.id), ["keep"]);
});

test("viewers can read zones but not change them; a session is required", async () => {
  const id = await newDrone();
  assert.equal((await h.call("GET", `/api/geofences/${id}`)).status, 401);
  assert.equal((await h.call("PUT", `/api/geofences/${id}`, { body: { zones: [] } })).status, 401);
  const viewer = await h.call("PUT", `/api/geofences/${id}`, { role: "viewer", body: { zones: [polygon("v")] } });
  assert.equal(viewer.status, 403, viewer.text);
  assert.match(viewer.json.error, /manage_geofences/);
  assert.deepEqual((await h.call("GET", `/api/geofences/${id}`, { role: "viewer" })).json.zones, []);
});

test("an unknown drone is a 404 for both read and write", async () => {
  assert.equal((await h.call("GET", "/api/geofences/no-such-drone", { role: "operator" })).status, 404);
  const put = await h.call("PUT", "/api/geofences/no-such-drone", { role: "operator", body: { zones: [polygon("x")] } });
  assert.equal(put.status, 404, put.text);
});

test("stored zones that no longer validate are dropped on read, not served", () => {
  const raw = [polygon("ok"), { id: "broken", type: "polygon", points: [] }, null, "x"];
  assert.deepEqual(storedZones(raw).map((z) => z.id), ["ok"]);
  assert.deepEqual(storedZones("not json"), []);
});
