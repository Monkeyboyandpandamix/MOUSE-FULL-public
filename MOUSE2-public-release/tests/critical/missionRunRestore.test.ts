/**
 * Mission runs a client can find again and the late answers execute waits for
 * (server/routes/missions.ts), through createApp() with a FakeVehicleAdapter in
 * the HAL, so no bridge runs and no vehicle is needed.
 *
 * RUN-RESTORE: GET /api/missions/runs lists runs newest first and filters by
 * active state, mission, drone and link, so the Mission panel can pick up a run
 * still in progress after a reload. A run records the drone on its link.
 *
 * CMD-LATE: a start the vehicle has not answered within the command timeout is
 * answered 202 (pending) and followed in the background: a late ack makes the
 * run "running", a late refusal fails it (and disarms a vehicle this run
 * armed). An arm acknowledged after its timeout is disarmed again, since the
 * run was already reported failed.
 *
 * MOUSE_MISSION_COMMAND_TIMEOUT_MS shortens the 12 s wait so these run fast.
 * Passwords are random per run (support/routeHarness.ts) and never printed.
 */
import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { useRouteHarness, CONN } from "./support/routeHarness";

delete process.env.OPENAIP_API_KEY;
const TIMEOUT_MS = 300;
const h = useRouteHarness({ MOUSE_MISSION_COMMAND_TIMEOUT_MS: String(TIMEOUT_MS) });

let hal: typeof import("../../server/hal");
let fake: import("../../server/hal").FakeVehicleAdapter;
let original: import("../../server/hal").FakeVehicleAdapter["sendCommand"];
/** Per action: how long the fake vehicle takes, and whether it then refuses. */
let behaviour: Record<string, { delayMs?: number; refuse?: string }> = {};
let sent: string[] = [];

before(async () => {
  hal = await import("../../server/hal");
  fake = new hal.FakeVehicleAdapter({ connection: CONN, validator: async () => ({ ok: true, data: { valid: true } }) as any });
  original = fake.sendCommand.bind(fake);
  (fake as any).sendCommand = async (conn: string, cmd: any) => {
    sent.push(String(cmd.action));
    const b = behaviour[cmd.action] || {};
    if (b.delayMs) await new Promise((r) => setTimeout(r, b.delayMs));
    if (b.refuse) return { ok: false, reason: "refused", error: b.refuse };
    return original(conn, cmd);
  };
});

beforeEach(async () => {
  hal.setVehicleAdapter(fake);
  const faa = await import("../../server/services/faaAirspace");
  faa.__setFaaTestHooks({
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ type: "FeatureCollection", features: [] }) }),
    bundledDir: path.join(h.dataDir, "no-bundled-airspace"),
  });
  const { commandLeases } = await import("../../server/routes/shared");
  commandLeases.clear();
  behaviour = {};
  sent = [];
  fake.armed = false;
  fake.reachable = true;
});

async function mission(): Promise<string> {
  const m = await h.call("POST", "/api/missions", { role: "operator", body: { name: `Run ${randomBytes(2).toString("hex")}`, homeLatitude: 29.7, homeLongitude: -95.4 } });
  assert.equal(m.status, 200, m.text);
  for (const [i, [lat, lng]] of [[29.7, -95.4], [29.71, -95.39]].entries()) {
    const w = await h.call("POST", "/api/waypoints", { role: "operator", body: { missionId: m.json.id, order: i, latitude: lat, longitude: lng, altitude: 30, action: "flythrough" } });
    assert.equal(w.status, 200, w.text);
  }
  return m.json.id;
}

async function runUntil(runId: string, ok: (run: any) => boolean, what: string): Promise<any> {
  let run: any = null;
  for (let i = 0; i < 100; i++) {
    run = (await h.call("GET", `/api/missions/runs/${runId}`, { role: "operator" })).json.run;
    if (ok(run)) return run;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.fail(`${what}: last run state ${JSON.stringify(run)}`);
}

let droneId = "";
test("a run records the drone on its link and its waypoint count; the list filters by state, mission, drone and link", async () => {
  const d = await h.call("POST", "/api/drones", { role: "admin", body: { name: "Quad", callsign: "RUN-1", connectionString: CONN } });
  assert.equal(d.status, 200, d.text);
  droneId = String(d.json.id);
  const id = await mission();

  // A start that never answers in time leaves an active ("starting") run.
  behaviour.mission_start = { delayMs: TIMEOUT_MS * 6 };
  const r = await h.call("POST", `/api/missions/${id}/execute`, { role: "operator", body: { connectionString: CONN } });
  assert.equal(r.status, 202, r.text);
  assert.equal(r.json.pending, true);
  assert.equal(r.json.run.status, "starting");
  assert.equal(r.json.run.droneId, droneId);
  assert.equal(r.json.run.waypointCount, 2);
  const runId = r.json.run.id;

  const q = (s: string) => h.call("GET", `/api/missions/runs${s}`, { role: "operator" });
  const ids = (res: any) => res.json.runs.map((x: any) => x.id);
  assert.ok(ids(await q("?active=1")).includes(runId));
  assert.deepEqual(ids(await q(`?active=1&missionId=${id}`)), [runId]);
  assert.deepEqual(ids(await q(`?active=1&droneId=${droneId}`)), [runId]);
  assert.deepEqual(ids(await q(`?active=1&connectionString=${encodeURIComponent(CONN)}`)), [runId]);
  assert.deepEqual(ids(await q("?active=1&droneId=someone-else")), []);
  assert.deepEqual(ids(await q(`?active=1&connectionString=${encodeURIComponent("tcp:127.0.0.1:5999")}`)), []);
  assert.equal((await q("?limit=1")).json.runs.length, 1);
  assert.equal((await h.call("GET", "/api/missions/runs")).status, 401, "a session is required");
  assert.equal((await h.call("GET", "/api/missions/runs", { role: "viewer" })).status, 403, "as for one run, viewers cannot list runs");

  // The late ack arrives: the run is running, and still listed as active.
  const running = await runUntil(runId, (x) => x.status === "running", "late start ack");
  assert.equal(running.error, null);
  assert.ok(ids(await q("?active=1")).includes(runId));

  // Stopped: no longer active, still listed.
  const stop = await h.call("POST", `/api/missions/runs/${runId}/stop`, { role: "operator" });
  assert.equal(stop.status, 200, stop.text);
  assert.ok(!ids(await q("?active=1")).includes(runId));
  assert.ok(ids(await q(`?missionId=${id}`)).includes(runId));
});

test("a start refused after its timeout fails the run and disarms the vehicle this run armed", async () => {
  const id = await mission();
  behaviour.mission_start = { delayMs: TIMEOUT_MS * 3, refuse: "MISSION_START denied" };
  const r = await h.call("POST", `/api/missions/${id}/execute`, { role: "operator", body: { connectionString: CONN, armBeforeStart: true } });
  assert.equal(r.status, 202, r.text);
  assert.equal(fake.armed, true, "armed before the start");
  const failed = await runUntil(r.json.run.id, (x) => x.status === "failed", "late start refusal");
  assert.match(failed.error, /MISSION_START denied/);
  assert.match(failed.error, /disarmed again/);
  assert.equal(fake.armed, false);
  assert.deepEqual(sent, ["arm", "mission_start", "disarm"]);
});

test("a run stopped while its start is pending is not revived by the late ack", async () => {
  const id = await mission();
  behaviour.mission_start = { delayMs: TIMEOUT_MS * 4 };
  const r = await h.call("POST", `/api/missions/${id}/execute`, { role: "operator", body: { connectionString: CONN } });
  assert.equal(r.status, 202, r.text);
  const stop = await h.call("POST", `/api/missions/runs/${r.json.run.id}/stop`, { role: "operator" });
  assert.equal(stop.status, 200, stop.text);
  await new Promise((res) => setTimeout(res, TIMEOUT_MS * 6));
  const run = (await h.call("GET", `/api/missions/runs/${r.json.run.id}`, { role: "operator" })).json.run;
  assert.equal(run.status, "stopped");
});

test("an arm acknowledged after its timeout fails the run, sends no start, and is disarmed again", async () => {
  const id = await mission();
  behaviour.arm = { delayMs: TIMEOUT_MS * 3 };
  const r = await h.call("POST", `/api/missions/${id}/execute`, { role: "operator", body: { connectionString: CONN, armBeforeStart: true } });
  assert.equal(r.status, 500, r.text);
  assert.equal(r.json.run.status, "failed");
  const runId = r.json.run.id;
  assert.match(r.json.run.error, /did not answer in time/);
  const run = await runUntil(runId, (x) => /answered late/.test(String(x.error)), "disarm after a late arm");
  assert.match(run.error, /the vehicle was disarmed again/);
  assert.equal(run.status, "failed");
  assert.equal(fake.armed, false);
  assert.ok(!sent.includes("mission_start"), "no start after a failed arm");
  assert.deepEqual(sent, ["arm", "disarm"]);
});

test("a viewer (no flight_control) cannot execute; nothing reaches the vehicle", async () => {
  const id = await mission();
  const viewer = await h.call("POST", `/api/missions/${id}/execute`, { role: "viewer", body: { connectionString: CONN } });
  assert.equal(viewer.status, 403, viewer.text);
  assert.deepEqual(sent, [], "nothing reached the vehicle");
});
