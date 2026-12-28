/**
 * Mission execution over HTTP (server/routes/missions.ts): POST
 * /api/missions/:id/execute and the run routes (/api/missions/runs/:id,
 * .../stop, .../complete), through createApp() with a FakeVehicleAdapter in
 * the HAL, so no bridge runs and no vehicle is needed.
 *
 * Covers the guards in front of the vehicle: role, request validation,
 * waypoint range checks, the no-fly check against FAA restriction layers (a
 * fake FAA fetch, never the network) and its audited override, and what a
 * refused upload or arm leaves behind (no start command, no armed vehicle).
 *
 * COV7-MSTART / COV7-MSTOP (fixed, owner go-ahead 2026-12-10): execute sends
 * MAV_CMD_MISSION_START (bridge action "mission_start") and stop switches to
 * LAND; both used to be refused by executeUnifiedCommand, so a mission was
 * uploaded but never started and Stop commanded nothing. A start that fails
 * after this run armed the vehicle disarms it again.
 *
 * Passwords are random per run (support/routeHarness.ts) and never printed.
 */
import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { useRouteHarness, CONN } from "./support/routeHarness";

delete process.env.OPENAIP_API_KEY;
const h = useRouteHarness();

let hal: typeof import("../../server/hal");
let fake: import("../../server/hal").FakeVehicleAdapter;
let shared: typeof import("../../server/routes/shared");
let faaFetches: string[] = [];
/** Polygons the fake FAA "national security" layer returns for any query. */
let nationalZones: Array<{ lng: number; lat: number; d: number }> = [];

const square = (lng: number, lat: number, d: number) => ({
  type: "Feature",
  geometry: { type: "Polygon", coordinates: [[[lng, lat], [lng + d, lat], [lng + d, lat + d], [lng, lat + d], [lng, lat]]] },
  properties: { NAME: "Test restricted area" },
});

before(async () => {
  hal = await import("../../server/hal");
  fake = new hal.FakeVehicleAdapter({ connection: CONN, validator: async () => ({ ok: true, data: { valid: true } }) as any });
  shared = await import("../../server/routes/shared");
});

beforeEach(async () => {
  // Installed per test: createApp() installs the bridge adapter when it starts,
  // and the harness's start-up may finish after this file's before() hook.
  hal.setVehicleAdapter(fake);
  const faa = await import("../../server/services/faaAirspace");
  // No network: every FAA query goes to this fake; resetting also clears the caches.
  faa.__setFaaTestHooks({
    fetch: async (url: string) => {
      faaFetches.push(url);
      const body = url.includes("National_Security")
        ? { type: "FeatureCollection", features: nationalZones.map((z) => square(z.lng, z.lat, z.d)) }
        : { type: "FeatureCollection", features: [] };
      return { ok: true, status: 200, json: async () => body };
    },
    bundledDir: path.join(h.dataDir, "no-bundled-airspace"),
  });
  faaFetches = [];
  nationalZones = [];
  fake.armed = false;
  fake.reachable = true;
  fake.calls.length = 0;
});

async function missionWith(wps: Array<{ lat: number; lng: number; alt: number }>): Promise<string> {
  const m = await h.call("POST", "/api/missions", { role: "operator", body: { name: "Exec test", homeLatitude: 29.7, homeLongitude: -95.4 } });
  assert.equal(m.status, 200, m.text);
  for (const [i, w] of wps.entries()) {
    const r = await h.call("POST", "/api/waypoints", {
      role: "operator",
      body: { missionId: m.json.id, order: i, latitude: w.lat, longitude: w.lng, altitude: w.alt, action: "flythrough" },
    });
    assert.equal(r.status, 200, r.text);
  }
  return m.json.id;
}

const ROUTE = [
  { lat: 29.70, lng: -95.40, alt: 30 },
  { lat: 29.71, lng: -95.39, alt: 40 },
  { lat: 29.72, lng: -95.38, alt: 40 },
];
const vehicleMethods = () => fake.calls.map(([m]) => m);

/** Records every sendCommand action; `refuse` makes the vehicle say no to that action. */
function spyCommands(refuse?: string) {
  const actions: Array<Record<string, unknown>> = [];
  const original = fake.sendCommand.bind(fake);
  (fake as any).sendCommand = async (conn: string, cmd: any) => {
    actions.push({ ...cmd });
    if (refuse && cmd.action === refuse) return { ok: false, reason: "refused", error: "MODE_NOT_CONFIRMED" };
    return original(conn, cmd);
  };
  return { actions, restore: () => { (fake as any).sendCommand = original; } };
}

test("execute needs mission_planning: a viewer is refused before anything reaches the vehicle", async () => {
  const id = await missionWith(ROUTE);
  const r = await h.call("POST", `/api/missions/${id}/execute`, { role: "viewer", body: { connectionString: CONN } });
  assert.equal(r.status, 403);
  const anon = await h.call("POST", `/api/missions/${id}/execute`, { body: { connectionString: CONN } });
  assert.equal(anon.status, 401);
  assert.deepEqual(vehicleMethods(), []);
});

test("execute refuses a missing connection, an unknown mission and an empty mission", async () => {
  const id = await missionWith(ROUTE);
  const noConn = await h.call("POST", `/api/missions/${id}/execute`, { role: "operator", body: {} });
  assert.equal(noConn.status, 400);
  assert.match(noConn.json.error, /connectionString/);
  const unknown = await h.call("POST", "/api/missions/no-such-mission/execute", { role: "operator", body: { connectionString: CONN } });
  assert.equal(unknown.status, 404);
  const empty = await missionWith([]);
  const none = await h.call("POST", `/api/missions/${empty}/execute`, { role: "operator", body: { connectionString: CONN } });
  assert.equal(none.status, 400);
  assert.match(none.json.error, /no waypoints/);
  assert.deepEqual(vehicleMethods(), []);
});

test("execute refuses a waypoint above 500 m (or below 0) with one error per waypoint, and uploads nothing", async () => {
  const id = await missionWith([
    { lat: 29.70, lng: -95.40, alt: 30 },
    { lat: 29.71, lng: -95.39, alt: 600 },
    { lat: 29.72, lng: -95.38, alt: -5 },
  ]);
  const r = await h.call("POST", `/api/missions/${id}/execute`, { role: "operator", body: { connectionString: CONN } });
  assert.equal(r.status, 400);
  assert.equal(r.json.error, "Mission validation failed");
  assert.deepEqual(r.json.validationErrors, ["WP 2: altitude must be 0..500m", "WP 3: altitude must be 0..500m"]);
  assert.deepEqual(vehicleMethods(), []);
});

test("a route through a national-security restriction is refused (409) and nothing is uploaded", async () => {
  nationalZones = [{ lng: -95.395, lat: 29.70, d: 0.01 }];
  const id = await missionWith(ROUTE);
  const r = await h.call("POST", `/api/missions/${id}/execute`, { role: "operator", body: { connectionString: CONN, armBeforeStart: true } });
  assert.equal(r.status, 409, r.text);
  assert.match(r.json.error, /restricted\/no-fly/);
  assert.equal(r.json.blockedBy.length, 1);
  assert.deepEqual(r.json.routePolicyRequired, { overrideNoFlyRestrictions: true });
  assert.ok(faaFetches.some((u) => u.includes("National_Security")), "the FAA layer was queried");
  assert.deepEqual(vehicleMethods(), []);
  assert.equal(fake.armed, false);
  // overrideNoFlyRestrictions must be literally true
  const truthy = await h.call("POST", `/api/missions/${id}/execute`, {
    role: "operator",
    body: { connectionString: CONN, routePolicy: { overrideNoFlyRestrictions: "yes" } },
  });
  assert.equal(truthy.status, 409);
  assert.deepEqual(vehicleMethods(), []);
});

test("a route clear of the restriction is not blocked by it", async () => {
  nationalZones = [{ lng: -90, lat: 35, d: 0.01 }];
  const id = await missionWith(ROUTE);
  fake.refuseNext("uploadMission", "stop here");
  const r = await h.call("POST", `/api/missions/${id}/execute`, { role: "operator", body: { connectionString: CONN } });
  assert.notEqual(r.status, 409, r.text);
  assert.ok(vehicleMethods().includes("uploadMission"));
});

test("an override of the no-fly check is written to the audit log with the user and reason", async () => {
  nationalZones = [{ lng: -95.395, lat: 29.70, d: 0.01 }];
  const audit = path.join(h.dataDir, "audit_no_fly_override.jsonl");
  rmSync(audit, { force: true });
  const id = await missionWith(ROUTE);
  fake.refuseNext("uploadMission", "upload refused for the test");
  const r = await h.call("POST", `/api/missions/${id}/execute`, {
    role: "operator",
    body: { connectionString: CONN, routePolicy: { overrideNoFlyRestrictions: true, overrideReason: "x".repeat(600) } },
  });
  assert.equal(r.status, 500, r.text);
  assert.ok(existsSync(audit), "override audit line written");
  const lines = readFileSync(audit, "utf-8").trim().split("\n").map((l) => JSON.parse(l));
  const last = lines.at(-1);
  assert.equal(last.type, "no_fly_override");
  assert.equal(last.missionId, id);
  assert.equal(last.role, "operator");
  assert.equal(last.blockedCount, 1);
  assert.equal(last.reason.length, 500, "reason is capped at 500 characters");
});

test("a refused upload fails the run with the vehicle's reason; no arm or start is sent", async () => {
  const id = await missionWith(ROUTE);
  fake.refuseNext("uploadMission", "MAV_MISSION_DENIED");
  const r = await h.call("POST", `/api/missions/${id}/execute`, { role: "operator", body: { connectionString: CONN, armBeforeStart: true } });
  assert.equal(r.status, 500);
  assert.equal(r.json.success, false);
  assert.equal(r.json.run.status, "failed");
  assert.match(r.json.run.error, /MAV_MISSION_DENIED/);
  assert.deepEqual(r.json.run.commandIds, []);
  assert.deepEqual(vehicleMethods(), ["uploadMission"]);
  assert.equal(fake.armed, false);
  // The failed run is readable afterwards.
  const run = await h.call("GET", `/api/missions/runs/${r.json.run.id}`, { role: "operator" });
  assert.equal(run.status, 200);
  assert.equal(run.json.run.status, "failed");
  assert.equal(run.json.run.missionId, id);
});

test("an upload to an unreachable vehicle fails the run", async () => {
  const id = await missionWith(ROUTE);
  fake.reachable = false;
  const r = await h.call("POST", `/api/missions/${id}/execute`, { role: "operator", body: { connectionString: CONN } });
  assert.equal(r.status, 500);
  assert.equal(r.json.run.status, "failed");
  assert.match(r.json.run.error, /No heartbeat/);
});

test("a refused arm fails the run after upload and sends no start command", async () => {
  const id = await missionWith(ROUTE);
  fake.refuseNext("sendCommand", "PreArm: GPS not healthy");
  const r = await h.call("POST", `/api/missions/${id}/execute`, { role: "operator", body: { connectionString: CONN, armBeforeStart: true } });
  assert.equal(r.status, 500, r.text);
  assert.equal(r.json.run.status, "failed");
  assert.match(r.json.run.error, /PreArm: GPS not healthy/);
  assert.equal(r.json.armCommand.type, "arm");
  assert.notEqual(r.json.armCommand.status, "acked");
  assert.equal(r.json.run.commandIds.length, 1, "only the arm command");
  assert.equal(r.json.startCommand, undefined);
  assert.equal(fake.armed, false);
  assert.deepEqual(vehicleMethods(), ["uploadMission", "sendCommand"]);
});

test("without armBeforeStart the vehicle is never armed by execute", async () => {
  const id = await missionWith(ROUTE);
  const r = await h.call("POST", `/api/missions/${id}/execute`, { role: "operator", body: { connectionString: CONN } });
  assert.equal(fake.armed, false);
  assert.ok(vehicleMethods().includes("uploadMission"));
  // Whatever the start step did, the run has a definite outcome and is stored.
  const run = await h.call("GET", `/api/missions/runs/${r.json.run.id}`, { role: "operator" });
  assert.equal(run.status, 200);
  assert.ok(["running", "failed"].includes(run.json.run.status));
});

test("execute starts the mission (MISSION_START) and reports the run as running", async () => {
  const id = await missionWith(ROUTE);
  const spy = spyCommands();
  try {
    const r = await h.call("POST", `/api/missions/${id}/execute`, { role: "operator", body: { connectionString: CONN, armBeforeStart: true } });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.run.status, "running");
    assert.deepEqual(spy.actions.map((a) => a.action), ["arm", "mission_start"]);
    assert.equal(fake.armed, true);
  } finally {
    spy.restore();
  }
});

test("a refused start after arming disarms the vehicle again and fails the run", async () => {
  const id = await missionWith(ROUTE);
  const spy = spyCommands("mission_start");
  try {
    const r = await h.call("POST", `/api/missions/${id}/execute`, { role: "operator", body: { connectionString: CONN, armBeforeStart: true } });
    assert.equal(r.status, 500, r.text);
    assert.equal(r.json.run.status, "failed");
    assert.deepEqual(spy.actions.map((a) => a.action), ["arm", "mission_start", "disarm"]);
    assert.equal(fake.armed, false, "not left armed on the ground");
    assert.match(r.json.run.error, /disarmed again/);
    assert.equal(r.json.run.commandIds.length, 3);
  } finally {
    spy.restore();
  }
});

test("a refused start without armBeforeStart sends no disarm", async () => {
  const id = await missionWith(ROUTE);
  const spy = spyCommands("mission_start");
  try {
    const r = await h.call("POST", `/api/missions/${id}/execute`, { role: "operator", body: { connectionString: CONN } });
    assert.equal(r.json.run.status, "failed");
    assert.deepEqual(spy.actions.map((a) => a.action), ["mission_start"]);
  } finally {
    spy.restore();
  }
});

test("run routes: unknown run ids are 404; a viewer cannot read runs", async () => {
  assert.equal((await h.call("GET", "/api/missions/runs/no-such-run", { role: "operator" })).status, 404);
  assert.equal((await h.call("POST", "/api/missions/runs/no-such-run/stop", { role: "operator", body: {} })).status, 404);
  assert.equal((await h.call("POST", "/api/missions/runs/no-such-run/complete", { role: "operator", body: {} })).status, 404);
  assert.equal((await h.call("GET", "/api/missions/runs/no-such-run", { role: "viewer" })).status, 403);
  assert.equal((await h.call("POST", "/api/missions/runs/no-such-run/stop", { role: "viewer", body: {} })).status, 403);
});

function seedRun(status: string, missionId = "seeded-mission") {
  const id = `seed-${Math.random().toString(36).slice(2, 10)}`;
  const now = new Date().toISOString();
  shared.setMissionRunRecord(id, {
    id,
    missionId,
    status: status as any,
    error: null,
    createdAt: now,
    updatedAt: now,
    connectionString: CONN,
    commandIds: [],
  });
  return id;
}

test("complete: only a running run can be completed; it records the explicit signal", async () => {
  const failed = seedRun("failed");
  const refused = await h.call("POST", `/api/missions/runs/${failed}/complete`, { role: "operator", body: {} });
  assert.equal(refused.status, 409);
  assert.match(refused.json.error, /'failed' state/);

  const running = seedRun("running");
  const done = await h.call("POST", `/api/missions/runs/${running}/complete`, { role: "operator", body: {} });
  assert.equal(done.status, 200, done.text);
  assert.equal(done.json.run.status, "completed");
  assert.equal(done.json.run.completionSource, "explicit_signal");
  assert.ok(done.json.run.completedAt);
  const again = await h.call("POST", `/api/missions/runs/${running}/complete`, { role: "operator", body: {} });
  assert.equal(again.status, 409, "a completed run cannot be completed twice");
});

test("stop sends a command for the run's link and records its outcome", async () => {
  const running = seedRun("running");
  const r = await h.call("POST", `/api/missions/runs/${running}/stop`, { role: "operator", body: {} });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.stopCommand.type, "mission_stop");
  assert.equal(r.json.run.commandIds.length, 1);
  assert.equal(r.json.success, r.json.stopCommand.status === "acked");
  assert.equal(r.json.run.status, r.json.success ? "stopped" : "failed");
});

test("stop lands the vehicle", async () => {
  const running = seedRun("running");
  const spy = spyCommands();
  try {
    const r = await h.call("POST", `/api/missions/runs/${running}/stop`, { role: "operator", body: {} });
    assert.equal(r.json.success, true, r.text);
    assert.equal(r.json.run.status, "stopped");
    assert.deepEqual(spy.actions, [{ action: "set_mode", mode: "LAND" }]);
  } finally {
    spy.restore();
  }
});

/** A loopback stand-in for the OpenAIP API (never the real one). */
async function withOpenAip(handler: http.RequestListener, fn: (key: string) => Promise<void>) {
  const provider = http.createServer(handler);
  await new Promise<void>((r) => provider.listen(0, "127.0.0.1", r));
  const key = `k-${Math.random().toString(36).slice(2)}`;
  process.env.OPENAIP_API_KEY = key;
  process.env.OPENAIP_BASE_URL = `http://127.0.0.1:${(provider.address() as AddressInfo).port}/api/`;
  try {
    await fn(key);
  } finally {
    delete process.env.OPENAIP_API_KEY;
    delete process.env.OPENAIP_BASE_URL;
    provider.closeAllConnections();
    provider.close();
  }
}

test("with an OpenAIP key, live restricted airspace from the provider also blocks the route", async () => {
  const seen: Array<{ url: string; key: string | undefined }> = [];
  await withOpenAip((req, res) => {
    seen.push({ url: String(req.url), key: req.headers["x-openaip-api-key"] as string | undefined });
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({
      items: [
        { _id: "r1", name: "R-0001 Test Range", type: "RESTRICTED", geometry: { type: "Polygon", coordinates: [[[-95.395, 29.70], [-95.385, 29.70], [-95.385, 29.71], [-95.395, 29.71], [-95.395, 29.70]]] } },
        { _id: "c1", name: "Class E", type: "CLASS_E", geometry: { type: "Polygon", coordinates: [[[-96, 29], [-94, 29], [-94, 31], [-96, 31], [-96, 29]]] } },
      ],
    }));
  }, async (key) => {
    const id = await missionWith(ROUTE);
    const r = await h.call("POST", `/api/missions/${id}/execute`, { role: "operator", body: { connectionString: CONN } });
    assert.equal(r.status, 409, r.text);
    assert.deepEqual(r.json.blockedBy.map((z: any) => z.id), ["r1"], "only the restricted area, not class E");
    assert.equal(seen.length, 1);
    assert.match(seen[0].url, /^\/api\/airspaces\?bbox=/);
    assert.equal(seen[0].key, key);
    assert.deepEqual(vehicleMethods(), []);
  });
});

test("an OpenAIP error answer adds no zones; the FAA layers still apply", async () => {
  await withOpenAip((_req, res) => { res.statusCode = 503; res.end("down"); }, async () => {
    nationalZones = [{ lng: -95.395, lat: 29.70, d: 0.01 }];
    const id = await missionWith(ROUTE);
    const r = await h.call("POST", `/api/missions/${id}/execute`, { role: "operator", body: { connectionString: CONN } });
    assert.equal(r.status, 409);
    assert.equal(r.json.blockedBy.length, 1);
  });
});
