/**
 * LEASE-SCOPE: the command lease applies to every route that acts on a vehicle,
 * not only /api/commands/dispatch, with one emergency rule (server/commandLease.ts).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { useRouteHarness, onBridge, bridgeCalls, calls, type BridgeReply } from "./support/routeHarness";
import {
  checkCommandLease,
  isSafetyAction,
  isVehicleWrite,
  requestTargets,
} from "../../server/commandLease";
import { acquireCommandLease, commandLeases } from "../../server/routes/shared";

const h = useRouteHarness();
const ACCEPTED: BridgeReply = { stdout: { success: true, ack: 0, ackName: "ACCEPTED" } };
let port = 5900;
const freshConn = () => `tcp:127.0.0.1:${port++}`;

async function leaseHeldBy(conn: string, role: "admin" | "operator") {
  return (await h.call("GET", `/api/commands/lease?connectionString=${encodeURIComponent(conn)}`, { role })).json;
}

// ---- pure rules ----

test("which writes act on a vehicle", () => {
  for (const [path, method, body] of [
    ["/api/mavlink/vehicle/action", "POST", {}],
    ["/api/mavlink/swarm/action", "POST", {}],
    ["/api/mavlink/params/frame_class", "PATCH", {}],
    ["/api/missions/abc/execute", "POST", {}],
    ["/api/missions/runs/r1/stop", "POST", {}],
    ["/api/telemetry/streams/7", "DELETE", {}],
    ["/api/gps-denied/configure", "POST", { dryRun: false }],
    ["/api/firmware/flash", "POST", {}],
    ["/api/follow/start", "POST", {}],
    ["/api/stabilization/supervisor/start", "POST", { act: true }],
  ] as const) {
    assert.equal(isVehicleWrite(path, method, body), true, `${method} ${path}`);
  }
  for (const [path, method, body] of [
    ["/api/mavlink/vehicle/action", "GET", {}],
    ["/api/mavlink/mission/validate", "POST", {}],
    ["/api/mavlink/params/compare", "POST", {}],
    ["/api/mavlink/dataflash/download", "POST", {}],
    ["/api/gps-denied/configure", "POST", {}],
    ["/api/mavlink/failsafe/lost-link", "POST", { dryRun: true }],
    ["/api/drones/1", "PATCH", {}],
    ["/api/stabilization/compute", "POST", {}],
    ["/api/stabilization/supervisor/start", "POST", { act: false }], // advisory: sends nothing
    ["/api/stabilization/supervisor/stop", "POST", {}], // ends supervision only
  ] as const) {
    assert.equal(isVehicleWrite(path, method, body), false, `${method} ${path}`);
  }
});

test("targets come from the body, payload, swarm lists and formation slots", () => {
  assert.deepEqual(
    requestTargets("/api/mavlink/swarm/formation-mission", { slots: [{ connectionString: " tcp:1.2.3.4:1 " }, {}] }, {}),
    ["tcp:1.2.3.4:1"],
  );
  assert.deepEqual(requestTargets("/api/mavlink/swarm/action", { connectionStrings: ["a", "b", ""] }, {}), ["a", "b"]);
  assert.deepEqual(requestTargets("/api/commands/dispatch", { payload: { connectionString: "x" } }, {}), ["x"]);
  assert.deepEqual(requestTargets("/api/mavlink/command", {}, {}, { MAVLINK_CONNECTION: "udp:0.0.0.0:14550" }), ["udp:0.0.0.0:14550"]);
  assert.deepEqual(requestTargets("/api/mavlink/vehicle/action", {}, {}, { MAVLINK_CONNECTION: "udp:0.0.0.0:14550" }), []);
});

test("only actions that make the vehicle safer count for the emergency rule", () => {
  assert.equal(isSafetyAction("/api/commands/dispatch", { type: "land" }), true);
  assert.equal(isSafetyAction("/api/commands/dispatch", { type: "abort" }), true);
  assert.equal(isSafetyAction("/api/commands/dispatch", { type: "set_mode", payload: { mode: "smart_rtl" } }), true);
  assert.equal(isSafetyAction("/api/commands/dispatch", { type: "terminal", payload: { command: "mavlink_shell 'mode brake'" } }), true);
  assert.equal(isSafetyAction("/api/mavlink/vehicle/action", { action: "set_mode", mode: "RTL" }), true);
  assert.equal(isSafetyAction("/api/mavlink/swarm/action", { action: "land" }), true);
  assert.equal(isSafetyAction("/api/follow/stop", {}), true);
  for (const [p, b] of [
    ["/api/commands/dispatch", { type: "arm" }],
    ["/api/commands/dispatch", { type: "takeoff" }],
    ["/api/commands/dispatch", { type: "disarm" }],
    ["/api/commands/dispatch", { type: "set_mode", payload: { mode: "GUIDED" } }],
    ["/api/commands/dispatch", { type: "terminal", payload: { command: "mavlink_shell 'mode auto'" } }],
    ["/api/mavlink/vehicle/action", { action: "set_mode", mode: "AUTO" }],
    ["/api/mavlink/vehicle/action", { action: "takeoff" }],
    ["/api/mavlink/swarm/action", { action: "arm" }],
    ["/api/follow/start", {}],
  ] as const) {
    assert.equal(isSafetyAction(p, b), false, JSON.stringify([p, b]));
  }
});

test("without Emergency Override even a landing is refused on another user's drone", () => {
  const conn = freshConn();
  acquireCommandLease(conn, "u-holder", "Holder");
  const user = { userId: "u-other", canOverride: false };
  const land = checkCommandLease("/api/commands/dispatch", { type: "land" }, [conn], user);
  assert.equal(land.ok, false);
  if (!land.ok) assert.match(land.body.error, /Emergency Override/);
  const withOverride = checkCommandLease("/api/commands/dispatch", { type: "land" }, [conn], { ...user, canOverride: true });
  assert.equal(withOverride.ok, true);
  if (withOverride.ok) assert.deepEqual(withOverride.override, [{ connectionString: conn, from: "Holder" }]);
  const arm = checkCommandLease("/api/commands/dispatch", { type: "arm" }, [conn], { ...user, canOverride: true });
  assert.equal(arm.ok, false);
  commandLeases.clear();
});

// ---- over HTTP: the routes that used to ignore the lease ----

async function takeLease(conn: string) {
  onBridge(() => ACCEPTED);
  const r = await h.call("POST", "/api/commands/dispatch", { role: "operator", body: { type: "arm", connectionString: conn } });
  assert.equal(r.json.success, true);
}

test("vehicle/action, swarm, mission execute and automation refuse another user's drone before any bridge runs", async () => {
  const conn = freshConn();
  await takeLease(conn);
  const n = calls.length;
  const refused: Array<[string, unknown]> = [
    ["/api/mavlink/vehicle/action", { action: "arm", connectionString: conn }],
    ["/api/mavlink/vehicle/action", { action: "takeoff", altitude: 10, connectionString: conn }],
    ["/api/mavlink/swarm/action", { action: "arm", connectionStrings: [freshConn(), conn] }],
    ["/api/mavlink/swarm/sync-action", { action: "arm", connectionStrings: [conn] }],
    ["/api/missions/m1/execute", { connectionString: conn }],
    ["/api/mavlink/mission/upload", { connectionString: conn, waypoints: [] }],
    ["/api/mavlink/fence/upload", { connectionString: conn, zones: [] }],
    ["/api/mavlink/airframe/apply", { connectionString: conn }],
    ["/api/gps-denied/source-set", { connectionString: conn, set: 2 }],
    ["/api/automation/scripts/execute", { connectionString: conn, scriptId: "x" }],
  ];
  for (const [path, body] of refused) {
    const r = await h.call("POST", path, { role: "admin", body });
    assert.equal(r.status, 409, path);
    assert.match(r.json.error, /controlled by/i, path);
  }
  const p = await h.call("PATCH", "/api/mavlink/params/FRAME_CLASS", { role: "admin", body: { connectionString: conn, value: 1 } });
  assert.equal(p.status, 409);
  assert.equal(bridgeCalls(n).length, 0, "no bridge started for a refused request");
});

test("previews and read-only requests are not blocked by the lease", async () => {
  const conn = freshConn();
  await takeLease(conn);
  const r = await h.call("POST", "/api/mavlink/mission/validate", { role: "admin", body: { connectionString: conn, waypoints: [] } });
  assert.notEqual(r.status, 409);
  const g = await h.call("GET", `/api/commands/lease?connectionString=${encodeURIComponent(conn)}`, { role: "admin" });
  assert.equal(g.status, 200);
});

test("vehicle/action takes the lease on success, so dispatch by another user is then refused", async () => {
  const conn = freshConn();
  onBridge(() => ({ stdout: { success: true, ack: 0 } }));
  const r = await h.call("POST", "/api/mavlink/vehicle/action", { role: "operator", body: { action: "arm", connectionString: conn } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal((await leaseHeldBy(conn, "operator")).hasLease, true);
  const blocked = await h.call("POST", "/api/commands/dispatch", { role: "admin", body: { type: "arm", connectionString: conn } });
  assert.equal(blocked.status, 409);
});

test("a refused vehicle/action does not take the lease", async () => {
  const conn = freshConn();
  onBridge(() => ({ stdout: { success: false, error: "denied" }, code: 1 }));
  await h.call("POST", "/api/mavlink/vehicle/action", { role: "operator", body: { action: "arm", connectionString: conn } });
  assert.equal((await leaseHeldBy(conn, "admin")).lease, null);
});

test("emergency rule over vehicle/action and swarm: RTL goes through and the lease passes over; GUIDED does not", async () => {
  const conn = freshConn();
  await takeLease(conn);
  onBridge(() => ({ stdout: { success: true, ack: 0 } }));
  const guided = await h.call("POST", "/api/mavlink/vehicle/action", { role: "admin", body: { action: "set_mode", mode: "GUIDED", connectionString: conn } });
  assert.equal(guided.status, 409);
  const rtl = await h.call("POST", "/api/mavlink/vehicle/action", { role: "admin", body: { action: "set_mode", mode: "RTL", connectionString: conn } });
  assert.equal(rtl.status, 200, JSON.stringify(rtl.json));
  assert.equal((await leaseHeldBy(conn, "admin")).hasLease, true);

  const conn2 = freshConn();
  await takeLease(conn2);
  const land = await h.call("POST", "/api/mavlink/swarm/action", { role: "admin", body: { action: "set_mode", mode: "LAND", connectionStrings: [conn2] } });
  assert.notEqual(land.status, 409);
});

test("a viewer still gets 403, not a lease answer", async () => {
  const conn = freshConn();
  await takeLease(conn);
  const r = await h.call("POST", "/api/mavlink/vehicle/action", { role: "viewer", body: { action: "arm", connectionString: conn } });
  assert.equal(r.status, 403);
});
