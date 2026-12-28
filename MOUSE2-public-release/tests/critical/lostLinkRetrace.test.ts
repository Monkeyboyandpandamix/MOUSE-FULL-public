/**
 * Lost-link route retrace for ArduPlane (mission return path) and PX4 (RTL_TYPE 2),
 * owner decision 2026-12-08: the generated mission, and the routes against a
 * FakeVehicleAdapter plus a fake raw-mission bridge (nothing spawned).
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  CMD,
  FRAME,
  buildPlaneReturnPath,
  metresBetween,
  missionWithReturnPath,
  planeMinLegM,
  planeReturnPathStatus,
  px4MissionRouteStatus,
  splitOwnReturnPath,
  type HomePosition,
  type RawMissionItem,
} from "../../server/services/retrace";
import { planLostLink } from "../../server/services/lostLink";
import { setRetraceMissionBridge, type RetraceMissionBridge } from "../../server/services/retraceBridge";
import { removeAtExit } from "./support/removeAtExit";

const HOME: HomePosition = { lat: -35.363261, lng: 149.16523, altitude: 584 };
const off = (n: number, e: number) => ({
  lat: HOME.lat + n / 111_320,
  lng: HOME.lng + e / (111_320 * Math.cos((HOME.lat * Math.PI) / 180)),
});
const e7 = (d: number) => Math.round(d * 1e7);
const item = (command: number, p: { lat: number; lng: number } | null, z = 80, frame: number = FRAME.GLOBAL_RELATIVE_ALT, params = [0, 0, 0, 0]): RawMissionItem => ({
  seq: 0, frame: p ? frame : FRAME.MISSION, command, params, x: p ? e7(p.lat) : 0, y: p ? e7(p.lng) : 0, z, autocontinue: 1,
});
const seqd = (items: RawMissionItem[]) => items.map((it, seq) => ({ ...it, seq }));
const homeItem = () => item(CMD.NAV_WAYPOINT, HOME, HOME.altitude, FRAME.GLOBAL);
const A = off(600, 0);
const B = off(600, 700);
const C = off(1300, 700);
// An operator mission: home, takeoff, A, a speed change, B, a loiter at C.
const operator = () =>
  seqd([
    homeItem(),
    item(CMD.NAV_TAKEOFF, { lat: 0, lng: 0 }, 50, FRAME.GLOBAL_RELATIVE_ALT, [15, 0, 0, 0]),
    item(CMD.NAV_WAYPOINT, A),
    { ...item(178, null), params: [0, 18, -1, 0] }, // DO_CHANGE_SPEED airspeed 18
    item(CMD.NAV_WAYPOINT, B),
    item(CMD.NAV_LOITER_TURNS, C, 90, FRAME.GLOBAL_RELATIVE_ALT, [2, 0, 80, 0]),
  ]);
const LEG = planeMinLegM(50, 80); // SITL plane.parm: WP_RADIUS 50, WP_LOITER_RAD 80

test("plane min leg: one turn diameter or WP_RADIUS, at least 50 m", () => {
  assert.equal(planeMinLegM(50, 80), 160);
  assert.equal(planeMinLegM(200, 60), 200);
  assert.equal(planeMinLegM(10, -20), 50, "counter-clockwise loiter radius is negative");
});

test("return path: waypoints reversed as plain fly-through items, then a loiter over home", () => {
  const r = buildPlaneReturnPath(operator(), HOME, { minLegM: LEG });
  assert.ok(r.ok, (r as any).error);
  if (!r.ok) return;
  const s = r.section;
  assert.equal(s[0].command, CMD.DO_RETURN_PATH_START);
  assert.deepEqual(s.slice(1, -1).map((it) => it.command), [CMD.NAV_WAYPOINT, CMD.NAV_WAYPOINT, CMD.NAV_WAYPOINT]);
  assert.deepEqual(s.slice(1, -1).map((it) => [it.x, it.y]), [C, B, A].map((p) => [e7(p.lat), e7(p.lng)]));
  assert.deepEqual(s.slice(1, -1).map((it) => it.params), [[0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]], "no hold, no loiter radius");
  assert.equal(s[1].z, 90, "keeps each waypoint's altitude");
  const last = s[s.length - 1];
  assert.equal(last.command, CMD.NAV_LOITER_UNLIM);
  assert.deepEqual([last.x, last.y], [e7(HOME.lat), e7(HOME.lng)]);
  assert.equal(last.frame, FRAME.GLOBAL_RELATIVE_ALT);
  assert.equal(last.z, 80, "home at the last waypoint's height");
  // No hover / loiter except the final one, no leg shorter than a turn diameter.
  const pts = [...r.points, r.home];
  for (let i = 1; i < pts.length; i++) assert.ok(metresBetween(pts[i - 1], pts[i]) >= LEG, `leg ${i}`);
});

test("return path: short legs, zero-length legs and points near home are dropped; altitudes are floored", () => {
  const items = seqd([
    homeItem(),
    item(CMD.NAV_WAYPOINT, off(100, 0)), // within a turn diameter of home: dropped
    item(CMD.NAV_WAYPOINT, A), // 50 m from the next kept point: dropped (short leg)
    item(CMD.NAV_WAYPOINT, off(650, 0), 10), // floored to 30 m
    item(CMD.NAV_WAYPOINT, off(650, 0), 10), // zero-length leg: dropped
    item(CMD.NAV_WAYPOINT, B, HOME.altitude + 100, FRAME.GLOBAL), // AMSL kept in its frame
  ]);
  const r = buildPlaneReturnPath(items, HOME, { minLegM: LEG });
  assert.ok(r.ok, (r as any).error);
  if (!r.ok) return;
  assert.equal(r.points.length, 2, JSON.stringify(r.points));
  assert.deepEqual(r.points.map((p) => p.frame), [FRAME.GLOBAL, FRAME.GLOBAL_RELATIVE_ALT]);
  assert.equal(r.points[0].alt, HOME.altitude + 100);
  assert.equal(r.points[1].alt, 30, "floored to the minimum");
  assert.ok(metresBetween(r.points[1], off(650, 0)) < 1);
  assert.equal(r.home.alt, 30);
});

test("return path refusals: landing, VTOL items, an operator return path, no waypoints, no home", () => {
  for (const cmd of [CMD.NAV_LAND, CMD.DO_LAND_START, CMD.NAV_VTOL_LAND, CMD.NAV_VTOL_TAKEOFF]) {
    const r = buildPlaneReturnPath(seqd([...operator(), item(cmd, cmd === CMD.DO_LAND_START ? null : HOME)]), HOME, { minLegM: LEG });
    assert.equal(r.ok, false, String(cmd));
  }
  // An operator DO_RETURN_PATH_START that is not ours (followed by a landing) is refused, never replaced.
  const theirs = seqd([...operator(), item(CMD.DO_RETURN_PATH_START, null), item(CMD.NAV_WAYPOINT, A), item(CMD.NAV_LAND, HOME, 0)]);
  assert.equal(missionWithReturnPath(theirs, HOME, { minLegM: LEG }).ok, false);
  assert.match((buildPlaneReturnPath(seqd([homeItem()]), HOME, { minLegM: LEG }) as any).error, /no waypoints/);
  assert.match((buildPlaneReturnPath(operator(), null, { minLegM: LEG }) as any).error, /home/);
  const near = seqd([homeItem(), item(CMD.NAV_WAYPOINT, off(50, 0))]);
  assert.match((buildPlaneReturnPath(near, HOME, { minLegM: LEG }) as any).error, /within 160 m of home/);
});

test("mission: operator items kept exactly, return path appended, re-apply replaces only our section", () => {
  const ops = operator();
  const m1 = missionWithReturnPath(ops, HOME, { minLegM: LEG });
  assert.ok(m1.ok);
  if (!m1.ok) return;
  assert.deepEqual(m1.mission.slice(0, ops.length), ops, "operator items untouched");
  assert.deepEqual(m1.mission.map((it) => it.seq), m1.mission.map((_, i) => i));
  assert.equal(m1.mission.length, ops.length + 5);
  const split = splitOwnReturnPath(m1.mission);
  assert.deepEqual(split.base, ops);
  assert.equal(split.section?.length, 5);
  const m2 = missionWithReturnPath(m1.mission, HOME, { minLegM: LEG });
  assert.ok(m2.ok);
  if (m2.ok) assert.deepEqual(m2.mission, m1.mission, "idempotent");
});

test("status: ready only when the mission ends with the return path built from its current waypoints", () => {
  const ops = operator();
  const m = missionWithReturnPath(ops, HOME, { minLegM: LEG });
  assert.ok(m.ok);
  if (!m.ok) return;
  assert.deepEqual(planeReturnPathStatus(m.mission, HOME, { minLegM: LEG }), { ready: true, present: true, waypoints: 3, error: null });
  const none = planeReturnPathStatus(ops, HOME, { minLegM: LEG });
  assert.equal(none.ready, false);
  assert.match(none.error!, /no return path/);
  // The operator moved B after applying: stale.
  const moved = m.mission.map((it) => (it.seq === 4 ? { ...it, x: it.x + 50_000 } : it));
  assert.equal(planeReturnPathStatus(moved, HOME, { minLegM: LEG }).ready, false);
});

test("PX4 status: what RTL_TYPE 2 does with the mission on the vehicle", () => {
  assert.match(px4MissionRouteStatus([]).note, /straight home/);
  const px4Mission = seqd([item(CMD.NAV_TAKEOFF, HOME, 20), item(CMD.NAV_WAYPOINT, A), item(CMD.NAV_WAYPOINT, B)]);
  assert.deepEqual({ ...px4MissionRouteStatus(px4Mission), note: "" }, { positionItems: 3, hasLanding: false, note: "" });
  assert.match(px4MissionRouteStatus(px4Mission).note, /backwards/);
  assert.equal(px4MissionRouteStatus(seqd([...px4Mission, item(CMD.DO_LAND_START, null), item(CMD.NAV_LAND, HOME, 0)])).hasLanding, true);
});

test("Copter keeps SmartRTL (unchanged)", () => {
  const r = planLostLink("ardupilot", "copter", { action: "retrace_then_rtl", gcsTimeoutS: 5, rcLoss: true, pilotHasRc: false });
  assert.ok(r.ok);
  if (r.ok) {
    assert.equal(r.plan.retraceMethod, "smartrtl");
    assert.deepEqual(r.plan.params, { FS_GCS_ENABLE: 3, FS_GCS_TIMEOUT: 5, FS_THR_ENABLE: 4, SRTL_POINTS: 300 });
  }
});

// --- routes ---------------------------------------------------------------------

class FakeBridge implements RetraceMissionBridge {
  writes: RawMissionItem[][] = [];
  failWrite: string | null = null;
  constructor(public items: RawMissionItem[], public home: HomePosition | null, public autopilot = "ardupilot") {}
  async read() {
    return { ok: true as const, data: { autopilot: this.autopilot, items: this.items, home: this.home } };
  }
  async write(_c: string, expected: RawMissionItem[], items: RawMissionItem[]) {
    if (this.failWrite) return { ok: false as const, error: this.failWrite };
    assert.deepEqual(expected, this.items, "write is guarded by the mission as read");
    this.writes.push(items);
    this.items = items;
    return { ok: true as const, data: { items } };
  }
}

const dataDir = mkdtempSync(path.join(tmpdir(), "mouse-retrace-"));
const PW = { admin: `A1-${randomBytes(12).toString("hex")}`, operator: `O1-${randomBytes(12).toString("hex")}`, viewer: `V1-${randomBytes(12).toString("hex")}` };
const CONN = "tcp:127.0.0.1:5760";
let server: Server;
let base = "";
let hal: typeof import("../../server/hal");
let admin = "";
let operatorToken = "";

before(async () => {
  Object.assign(process.env, {
    DATA_DIR: dataDir,
    DEFAULT_ADMIN_PASSWORD: PW.admin,
    DEFAULT_OPERATOR_PASSWORD: PW.operator,
    DEFAULT_VIEWER_PASSWORD: PW.viewer,
    NODE_ENV: "test",
  });
  for (const k of Object.keys(process.env)) {
    if (/^(FIREBASE_|GOOGLE_|GCLOUD_|MOUSE_TELEMETRY_STREAMS|MOUSE_MAVLINK_SIGNING_KEY)/.test(k)) delete process.env[k];
  }
  const { createApp } = await import("../../server/app");
  const { httpServer } = await createApp();
  server = httpServer;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  hal = await import("../../server/hal");
  admin = await login("admin");
  operatorToken = await login("operator");
});

after(async () => {
  try {
    setRetraceMissionBridge(null);
    server?.closeAllConnections?.();
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    removeAtExit(dataDir);
  } finally {
    setImmediate(() => process.exit(process.exitCode ?? 0));
  }
});

async function call(method: string, p: string, o: { token?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = {};
  if (o.token) headers["x-session-token"] = o.token;
  let body: string | undefined;
  if (o.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(o.body);
  }
  const res = await fetch(base + p, { method, headers, body });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json, text };
}

async function login(username: keyof typeof PW): Promise<string> {
  const r = await call("POST", "/api/auth/login", { body: { username, password: PW[username] } });
  assert.equal(r.status, 200, `login ${username}`);
  return r.json.sessionToken;
}

const planeParams = () => ({ FS_GCS_ENABL: 0, FS_LONG_TIMEOUT: 5, FS_LONG_ACTN: 0, THR_FAILSAFE: 1, RTL_AUTOLAND: 0, WP_RADIUS: 50, WP_LOITER_RAD: 80, MAV_GCS_SYSID: 255 });
const q = `connectionString=${encodeURIComponent(CONN)}`;

test("route: ArduPlane retrace appends the return path, then sets the parameters; status reads configured", async () => {
  const fake = new hal.FakeVehicleAdapter({ connection: CONN, params: planeParams(), mavType: 1 });
  hal.setVehicleAdapter(fake);
  const bridge = new FakeBridge(operator(), HOME);
  setRetraceMissionBridge(bridge);

  const st0 = await call("GET", `/api/mavlink/failsafe/lost-link?${q}`, { token: operatorToken });
  assert.equal(st0.status, 200, st0.text);
  assert.equal(st0.json.configured, false);
  assert.ok(st0.json.mismatches.includes("return path (mission)"));
  assert.equal(st0.json.retraceRoute.present, false);

  const put = await call("POST", "/api/mavlink/failsafe/lost-link", { token: admin, body: { connectionString: CONN } });
  assert.equal(put.status, 200, put.text);
  assert.equal(put.json.retraceMethod, "plane-return-path");
  assert.deepEqual(put.json.returnPath, { waypoints: 3, items: 5 });
  assert.equal(bridge.writes.length, 1);
  assert.deepEqual(bridge.writes[0].slice(0, operator().length), operator(), "operator items kept");
  assert.equal(fake.params.get("RTL_AUTOLAND"), 4);
  assert.equal(fake.params.get("FS_LONG_ACTN"), 1);
  assert.equal(fake.params.get("FS_GCS_ENABL"), 1);

  const st = await call("GET", `/api/mavlink/failsafe/lost-link?${q}`, { token: operatorToken });
  assert.equal(st.json.configured, true, JSON.stringify(st.json.mismatches));
  assert.equal(st.json.retraceRoute.ready, true);

  // Re-apply: our section is replaced, not doubled.
  const again = await call("POST", "/api/mavlink/failsafe/lost-link", { token: admin, body: { connectionString: CONN } });
  assert.equal(again.status, 200, again.text);
  assert.equal(bridge.items.length, operator().length + 5);
});

test("route: ArduPlane retrace refusals write nothing (armed, RTL_AUTOLAND in use, landing in mission, VTOL, bridge failure)", async () => {
  const check = async (params: Record<string, number>, bridge: FakeBridge, status: number, re: RegExp, extra: Record<string, unknown> = {}) => {
    const fake = new hal.FakeVehicleAdapter({ connection: CONN, params, mavType: 1, ...extra });
    hal.setVehicleAdapter(fake);
    setRetraceMissionBridge(bridge);
    const r = await call("POST", "/api/mavlink/failsafe/lost-link", { token: admin, body: { connectionString: CONN } });
    assert.equal(r.status, status, r.text);
    assert.match(r.json.error, re);
    assert.equal(bridge.writes.length, 0);
    for (const [k, v] of Object.entries(params)) assert.equal(fake.params.get(k), v, `${k} unchanged`);
  };
  await check(planeParams(), new FakeBridge(operator(), HOME), 409, /armed/, { armed: true });
  await check({ ...planeParams(), RTL_AUTOLAND: 2 }, new FakeBridge(operator(), HOME), 409, /RTL_AUTOLAND is 2/);
  await check(planeParams(), new FakeBridge(seqd([...operator(), item(CMD.NAV_LAND, HOME, 0)]), HOME), 422, /landing/);
  await check(planeParams(), new FakeBridge(seqd([homeItem()]), HOME), 422, /no waypoints/);
  await check(planeParams(), new FakeBridge(operator(), HOME), 422, /VTOL/, { mavType: 20 });
  const failing = new FakeBridge(operator(), HOME);
  failing.failWrite = "Read-back does not match what was sent (item 7 differs)";
  await check(planeParams(), failing, 502, /Read-back does not match.*Failsafe parameters were not changed/);
  const params = planeParams() as Record<string, number>;
  delete params.WP_LOITER_RAD;
  await check(params, new FakeBridge(operator(), HOME), 502, /WP_LOITER_RAD/);
});

test("route: ArduPlane plain return leaves the mission alone", async () => {
  const fake = new hal.FakeVehicleAdapter({ connection: CONN, params: planeParams(), mavType: 1 });
  hal.setVehicleAdapter(fake);
  const bridge = new FakeBridge(operator(), HOME);
  setRetraceMissionBridge(bridge);
  const r = await call("POST", "/api/mavlink/failsafe/lost-link", { token: admin, body: { connectionString: CONN, action: "rtl" } });
  assert.equal(r.status, 200, r.text);
  assert.equal(bridge.writes.length, 0);
  assert.equal(fake.params.get("RTL_AUTOLAND"), 0);
});

test("route: PX4 retrace sets RTL_TYPE 2, uploads nothing, reports the mission route and COM_DLL_EXCEPT", async () => {
  const fake = new hal.FakeVehicleAdapter({
    connection: CONN, autopilot: "px4", mavType: 2,
    params: { NAV_DLL_ACT: 0, COM_DL_LOSS_T: 10, NAV_RCL_ACT: 2, RTL_TYPE: 0, COM_DLL_EXCEPT: 1 },
  });
  hal.setVehicleAdapter(fake);
  const bridge = new FakeBridge(seqd([item(CMD.NAV_TAKEOFF, HOME, 20), item(CMD.NAV_WAYPOINT, A), item(CMD.NAV_WAYPOINT, B)]), null, "px4");
  setRetraceMissionBridge(bridge);
  const put = await call("POST", "/api/mavlink/failsafe/lost-link", { token: admin, body: { connectionString: CONN } });
  assert.equal(put.status, 200, put.text);
  assert.equal(fake.params.get("RTL_TYPE"), 2);
  assert.equal(fake.params.get("NAV_DLL_ACT"), 2);
  assert.equal(fake.params.get("COM_DLL_EXCEPT"), 1, "operator's exceptions are reported, never changed");
  assert.equal(bridge.writes.length, 0);
  const st = await call("GET", `/api/mavlink/failsafe/lost-link?${q}`, { token: operatorToken });
  assert.equal(st.json.configured, true, JSON.stringify(st.json.mismatches));
  assert.equal(st.json.retraceRoute.method, "px4-mission-reverse");
  assert.equal(st.json.retraceRoute.positionItems, 3);
  assert.ok(st.json.warnings.some((w: string) => /COM_DLL_EXCEPT is 1/.test(w)));
  const land = await call("POST", "/api/mavlink/failsafe/lost-link", { token: admin, body: { connectionString: CONN, action: "retrace_then_land" } });
  assert.equal(land.status, 422);
});
