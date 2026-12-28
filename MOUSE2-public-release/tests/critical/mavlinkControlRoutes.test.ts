/**
 * server/routes/mavlinkControl.ts over HTTP through createApp(), with a fake
 * MAVLink bridge (tests/critical/support/routeHarness.ts): gimbal command,
 * vehicle actions, manual control, swarm actions and formation planning.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { useRouteHarness, onBridge, bridgeCalls, calls, argOf, CONN, type BridgeReply } from "./support/routeHarness";

delete process.env.MAVLINK_CONNECTION;
const h = useRouteHarness();

const ACCEPTED: BridgeReply = { stdout: { success: true, ack: 0, ackName: "ACCEPTED" } };
const post = (p: string, role: "admin" | "operator" | "viewer" | undefined, body: unknown) => h.call("POST", p, { role, body });

test("control routes need a session, and a viewer is refused before any bridge starts", async () => {
  const n = calls.length;
  const routes: Array<[string, Record<string, unknown>]> = [
    ["/api/mavlink/command", { command: "gimbal_control", connectionString: CONN }],
    ["/api/mavlink/vehicle/action", { action: "arm", connectionString: CONN }],
    ["/api/mavlink/vehicle/action", { action: "takeoff", altitude: 10, connectionString: CONN }],
    ["/api/mavlink/manual-control", { connectionString: "/dev/ttyACM9", z: 600 }],
    ["/api/mavlink/swarm/action", { action: "arm", connectionStrings: [CONN] }],
    ["/api/mavlink/swarm/sync-action", { action: "arm", connectionStrings: [CONN] }],
    ["/api/mavlink/swarm/formation-plan", { count: 3 }],
    ["/api/mavlink/swarm/formation-mission", { slots: [] }],
  ];
  for (const [p, body] of routes) {
    assert.equal((await post(p, undefined, body)).status, 401, p);
    assert.equal((await post(p, "viewer", body)).status, 403, p);
  }
  assert.equal(bridgeCalls(n).length, 0);
});

// ---------- /api/mavlink/command (gimbal) ----------

test("gimbal command: refused without a command, a known command or a connection", async () => {
  const n = calls.length;
  assert.equal((await post("/api/mavlink/command", "operator", {})).status, 400);
  const unknown = await post("/api/mavlink/command", "operator", { command: "fire_missiles", connectionString: CONN });
  assert.equal(unknown.status, 400);
  assert.match(unknown.json.error, /Unknown command/);
  const noConn = await post("/api/mavlink/command", "operator", { command: "gimbal_control" });
  assert.equal(noConn.status, 400);
  assert.equal(noConn.json.hardware, false);
  assert.equal(bridgeCalls(n).length, 0);
});

test("gimbal command: angles are clamped to the mount's range before the bridge", async () => {
  onBridge(() => ACCEPTED);
  const n = calls.length;
  const r = await post("/api/mavlink/command", "operator", { command: "gimbal_control", connectionString: CONN, params: { pitch: 200, yaw: -999 } });
  assert.equal(r.status, 200);
  assert.equal(r.json.success, true);
  assert.equal(r.json.ack, 0);
  const [c] = bridgeCalls(n);
  assert.equal(argOf(c, "--action"), "gimbal");
  assert.equal(argOf(c, "--pitch"), "30");
  assert.equal(argOf(c, "--yaw"), "-180");
});

test("gimbal command: a bridge failure is a 500 and a missing ACK a 502", async () => {
  onBridge(() => ({ stdout: { success: false, error: "No heartbeat" }, code: 1 }));
  const fail = await post("/api/mavlink/command", "operator", { command: "gimbal_control", connectionString: CONN });
  assert.equal(fail.status, 500);
  assert.match(fail.json.error, /No heartbeat/);
  onBridge(() => ({ stdout: { success: true } }));
  const noAck = await post("/api/mavlink/command", "operator", { command: "gimbal_control", connectionString: CONN });
  assert.equal(noAck.status, 502);
  assert.match(noAck.json.error, /ACK/);
});

// ---------- /api/mavlink/vehicle/action ----------

test("vehicle action: invalid input is refused before any bridge starts", async () => {
  const n = calls.length;
  const cases: Array<[Record<string, unknown>, RegExp]> = [
    [{ action: "arm" }, /connectionString is required/],
    [{ action: "self_destruct", connectionString: CONN }, /action must be/],
    [{ action: "set_mode", connectionString: CONN }, /mode is required/],
    [{ action: "takeoff", altitude: -3, connectionString: CONN }, /altitude/],
    [{ action: "takeoff", altitude: "high", connectionString: CONN }, /altitude/],
    [{ action: "takeoff", altitude: 100000, connectionString: CONN }, /limit/],
  ];
  for (const [body, err] of cases) {
    const r = await post("/api/mavlink/vehicle/action", "admin", body);
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.match(r.json.error, err);
  }
  assert.equal(bridgeCalls(n).length, 0);
});

test("vehicle action: arm needs arm_disarm, takeoff needs flight_control; the operator has both", async () => {
  onBridge(() => ACCEPTED);
  const n = calls.length;
  const arm = await post("/api/mavlink/vehicle/action", "operator", { action: "arm", connectionString: CONN });
  assert.equal(arm.status, 200);
  assert.equal(arm.json.result.ack, 0);
  const takeoff = await post("/api/mavlink/vehicle/action", "operator", { action: "takeoff", altitude: 12, connectionString: CONN });
  assert.equal(takeoff.status, 200);
  const mode = await post("/api/mavlink/vehicle/action", "operator", { action: "set_mode", mode: "guided", connectionString: CONN });
  assert.equal(mode.status, 200);
  const gimbal = await post("/api/mavlink/vehicle/action", "operator", { action: "gimbal", pitch: -20, yaw: 5, connectionString: CONN });
  assert.equal(gimbal.status, 200);
  const [a, t, m, g] = bridgeCalls(n);
  assert.equal(argOf(a, "--action"), "arm");
  assert.equal(argOf(t, "--altitude"), "12");
  assert.equal(argOf(m, "--mode"), "GUIDED");
  assert.equal(argOf(g, "--pitch"), "-20");
  assert.equal(argOf(g, "--yaw"), "5");
});

test("vehicle action: a refused or failed command is a 500 with the bridge's reason", async () => {
  onBridge(() => ({ stdout: { success: false, ack: 4, ackName: "FAILED", error: "Arming checks failed" }, code: 1 }));
  const r = await post("/api/mavlink/vehicle/action", "admin", { action: "arm", connectionString: CONN });
  assert.equal(r.status, 500);
  assert.match(r.json.error, /Arming checks failed/);
  onBridge(() => ({ spawnError: "ENOENT" }));
  const e = await post("/api/mavlink/vehicle/action", "admin", { action: "disarm", connectionString: CONN });
  assert.equal(e.status, 500);
  assert.equal(e.json.success, false);
});

test("vehicle action: a connection to a public host never starts a process", async () => {
  const n = calls.length;
  onBridge(() => ACCEPTED);
  const r = await post("/api/mavlink/vehicle/action", "admin", { action: "arm", connectionString: "tcp:8.8.8.8:5760" });
  assert.equal(r.status, 500);
  assert.match(r.json.error, /Invalid connection/);
  assert.equal(calls.length, n);
});

// ---------- /api/mavlink/manual-control ----------

test("manual control: stick values are clamped to MAVLink ranges before the bridge", async () => {
  onBridge(() => ({ stdout: { success: true } }));
  const n = calls.length;
  const r = await post("/api/mavlink/manual-control", "operator", {
    connectionString: "/dev/ttyACM9", x: 9999, y: -9999, z: -5, r: "nan", buttons: 1e9, durationMs: 99999,
  });
  assert.equal(r.status, 200);
  assert.equal(r.json.persistent, false);
  const [c] = bridgeCalls(n);
  assert.equal(c.args[1], "manual");
  assert.equal(argOf(c, "--x"), "1000");
  assert.equal(argOf(c, "--y"), "-1000");
  assert.equal(argOf(c, "--z"), "0");
  assert.equal(argOf(c, "--r"), "0");
  assert.equal(argOf(c, "--buttons"), "65535");
  assert.equal(argOf(c, "--duration-ms"), "2000");
});

test("manual control: no connection is a 400 and a bridge failure a 500", async () => {
  const n = calls.length;
  assert.equal((await post("/api/mavlink/manual-control", "operator", { x: 1 })).status, 400);
  assert.equal(bridgeCalls(n).length, 0);
  onBridge(() => ({ stdout: { success: false, error: "link busy" }, code: 1 }));
  const r = await post("/api/mavlink/manual-control", "operator", { connectionString: "/dev/ttyACM9" });
  assert.equal(r.status, 500);
  assert.match(r.json.error, /link busy/);
});

// ---------- swarm ----------

test("swarm action: invalid input is refused before any bridge starts", async () => {
  const n = calls.length;
  for (const p of ["/api/mavlink/swarm/action", "/api/mavlink/swarm/sync-action"]) {
    assert.equal((await post(p, "operator", { action: "arm", connectionStrings: [] })).status, 400, p);
    assert.equal((await post(p, "operator", { action: "arm", connectionStrings: "x" })).status, 400, p);
    assert.equal((await post(p, "operator", { action: "takeoff", connectionStrings: [CONN] })).status, 400, p);
    const noMode = await post(p, "operator", { action: "set_mode", connectionStrings: [CONN] });
    assert.equal(noMode.status, 400, `${p} set_mode without a mode`);
  }
  assert.equal(bridgeCalls(n).length, 0);
});

test("swarm action: per-vehicle results; success only when at least one vehicle accepted", async () => {
  const good = "tcp:127.0.0.1:6001";
  const bad = "tcp:127.0.0.1:6002";
  onBridge((c) => (argOf(c, "--connection") === good ? ACCEPTED : { stdout: { success: false, error: "DENIED" }, code: 1 }));
  const r = await post("/api/mavlink/swarm/action", "operator", { action: "set_mode", mode: "loiter", connectionStrings: [good, bad] });
  assert.equal(r.status, 200);
  assert.equal(r.json.success, true);
  assert.equal(r.json.successCount, 1);
  assert.equal(r.json.total, 2);
  assert.deepEqual(r.json.results.map((x: any) => x.success), [true, false]);
  onBridge(() => ({ stdout: { success: false, error: "DENIED" }, code: 1 }));
  const none = await post("/api/mavlink/swarm/action", "operator", { action: "arm", connectionStrings: [good, bad] });
  assert.equal(none.json.success, false);
  assert.equal(none.json.successCount, 0);
});

test("swarm sync action: does not report success when vehicles refused", async () => {
  const a = "tcp:127.0.0.1:6011";
  const b = "tcp:127.0.0.1:6012";
  onBridge(() => ({ stdout: { success: false, error: "PreArm: GPS" }, code: 1 }));
  const none = await post("/api/mavlink/swarm/sync-action", "operator", { action: "arm", connectionStrings: [a, b] });
  assert.equal(none.json.success, false, "every vehicle refused");
  assert.match(none.json.error, /2 of 2/);
  onBridge((c) => (argOf(c, "--connection") === a ? ACCEPTED : { stdout: { success: false, error: "PreArm: GPS" }, code: 1 }));
  const some = await post("/api/mavlink/swarm/sync-action", "operator", { action: "arm", connectionStrings: [a, b] });
  assert.equal(some.json.success, false, "one vehicle refused");
  assert.equal(some.json.successCount, 1);
  assert.equal(some.json.total, 2);
  onBridge(() => ACCEPTED);
  const all = await post("/api/mavlink/swarm/sync-action", "operator", { action: "arm", connectionStrings: [a, b] });
  assert.equal(all.json.success, true);
  assert.equal(all.json.successCount, 2);
});

test("swarm sync action: vehicles run in order, staggerMs apart", async () => {
  onBridge(() => ACCEPTED);
  const conns = ["tcp:127.0.0.1:6021", "tcp:127.0.0.1:6022", "tcp:127.0.0.1:6023"];
  const n = calls.length;
  const r = await post("/api/mavlink/swarm/sync-action", "operator", { action: "set_mode", mode: "rtl", connectionStrings: conns, staggerMs: 120 });
  assert.equal(r.status, 200);
  assert.deepEqual(bridgeCalls(n).map((c) => argOf(c, "--connection")), conns);
  assert.ok(bridgeCalls(n).every((c) => argOf(c, "--mode") === "RTL"));
  const delays = r.json.results.map((x: any) => x.delayMs);
  assert.ok(delays[1] - delays[0] >= 100 && delays[2] - delays[1] >= 100, String(delays));
});

test("formation plan: slot offsets per formation, count clamped to 24", async () => {
  const plan = (body: Record<string, unknown>) => post("/api/mavlink/swarm/formation-plan", "operator", { originLat: 30, originLng: -95, spacingMeters: 10, ...body });
  const line = await plan({ formation: "line", count: 3 });
  assert.deepEqual(line.json.slots.map((s: any) => [s.offsetNorthM, s.offsetEastM]), [[0, 0], [0, 10], [0, 20]]);
  const column = await plan({ formation: "column", count: 2 });
  assert.deepEqual(column.json.slots.map((s: any) => [s.offsetNorthM, s.offsetEastM]), [[0, 0], [10, 0]]);
  const wedge = await plan({ formation: "wedge", count: 3 });
  assert.deepEqual(wedge.json.slots.map((s: any) => [s.offsetNorthM, s.offsetEastM]), [[0, 0], [10, 10], [10, -10]]);
  const grid = await plan({ formation: "grid", count: 4 });
  assert.deepEqual(grid.json.slots.map((s: any) => [s.offsetNorthM, s.offsetEastM]), [[0, 0], [0, 10], [10, 0], [10, 10]]);
  const many = await plan({ count: 500 });
  assert.equal(many.json.count, 24);
  // 10 m north is ~0.0000898 deg of latitude.
  assert.ok(Math.abs(column.json.slots[1].lat - 30 - 10 / 111320) < 1e-9);
});

test("formation mission: two items per valid slot, slots without a position dropped", async () => {
  const r = await post("/api/mavlink/swarm/formation-mission", "operator", {
    altitude: 30,
    holdSec: 4,
    slots: [{ lat: 30, lng: -95, connectionString: CONN }, { lat: "x", lng: -95 }, { lat: 30.001, lng: -95.001 }],
  });
  assert.equal(r.status, 200);
  assert.equal(r.json.count, 2);
  const [m] = r.json.missions;
  assert.equal(m.connectionString, CONN);
  assert.deepEqual(m.mission.map((w: any) => w.action), ["takeoff", "hover"]);
  assert.equal(m.mission[1].actionParams.hoverTime, 4);
  assert.equal(m.mission[0].altitude, 30);
});
