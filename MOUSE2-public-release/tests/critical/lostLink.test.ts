/**
 * Lost-link failsafe ("no signal follow-back"): the plan for each autopilot and
 * vehicle, and the routes against a FakeVehicleAdapter (no bridge spawned).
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
  copterFsOptions,
  parseLostLinkOptions,
  planLostLink,
  vehicleClassFromMavType,
  type LostLinkOptions,
  checkGcsHeartbeat,
  gcsSysidAccepts,
  isVtolMavType,
} from "../../server/services/lostLink";
import { removeAtExit } from "./support/removeAtExit";

const opts = (o: Partial<LostLinkOptions> = {}): LostLinkOptions => ({
  action: "retrace_then_rtl", gcsTimeoutS: 5, rcLoss: true, pilotHasRc: false, ...o,
});
const plan = (ap: any, v: any, o: Partial<LostLinkOptions> = {}) => {
  const r = planLostLink(ap, v, opts(o));
  assert.ok(r.ok, (r as any).error);
  return (r as any).plan;
};

test("ArduCopter: retrace (SmartRTL) then RTL on GCS and RC loss, acted on in every mode", () => {
  const p = plan("ardupilot", "copter");
  assert.deepEqual(p.params, { FS_GCS_ENABLE: 3, FS_GCS_TIMEOUT: 5, FS_THR_ENABLE: 4, SRTL_POINTS: 300 });
  assert.deepEqual(p.needsCurrent, ["FS_OPTIONS"]);
  assert.equal(p.retraceSupported, true);
  assert.match(p.summary, /retrace the flown path home \(if the recorded path is unusable: return home directly\)/);
});

test("ArduCopter: every action maps to the documented FS_GCS_ENABLE / FS_THR_ENABLE values", () => {
  const cases: Array<[LostLinkOptions["action"], number, number]> = [
    ["retrace_then_rtl", 3, 4],
    ["retrace_then_land", 4, 5],
    ["rtl", 1, 1],
    ["land", 5, 3],
  ];
  for (const [action, gcs, thr] of cases) {
    const p = plan("ardupilot", "copter", { action });
    assert.equal(p.params.FS_GCS_ENABLE, gcs, action);
    assert.equal(p.params.FS_THR_ENABLE, thr, action);
    assert.equal("SRTL_POINTS" in p.params, action.startsWith("retrace"), action);
  }
});

test("ArduCopter: RC loss can be left alone, and a pilot with RC keeps FS_OPTIONS as it is", () => {
  const p = plan("ardupilot", "copter", { rcLoss: false, pilotHasRc: true });
  assert.equal("FS_THR_ENABLE" in p.params, false);
  assert.deepEqual(p.needsCurrent, []);
});

test("FS_OPTIONS: only bit 4 (continue in pilot modes on GCS loss) is cleared", () => {
  assert.equal(copterFsOptions(16), 0);
  assert.equal(copterFsOptions(16 | 1 | 32), 33);
  assert.equal(copterFsOptions(5), 5);
  assert.equal(copterFsOptions(NaN), 0);
});

test("ArduRover: SmartRTL or RTL via FS_ACTION; 'land' holds", () => {
  assert.deepEqual(plan("ardupilot", "rover").params, { FS_GCS_ENABLE: 1, FS_TIMEOUT: 5, FS_ACTION: 3, FS_THR_ENABLE: 1, SRTL_POINTS: 300 });
  assert.equal(plan("ardupilot", "rover", { action: "retrace_then_land" }).params.FS_ACTION, 4);
  assert.equal(plan("ardupilot", "rover", { action: "land" }).params.FS_ACTION, 2);
});

test("ArduPlane: retrace = mission return path (RTL_AUTOLAND 4), plain return otherwise", () => {
  const p = plan("ardupilot", "plane");
  assert.deepEqual(p.params, { FS_GCS_ENABL: 1, FS_LONG_TIMEOUT: 5, FS_LONG_ACTN: 1, THR_FAILSAFE: 1, RTL_AUTOLAND: 4 });
  assert.equal(p.retraceSupported, true);
  assert.equal(p.retraceMethod, "plane-return-path");
  assert.deepEqual(p.needsCurrent, ["RTL_AUTOLAND", "WP_RADIUS", "WP_LOITER_RAD"]);
  assert.match(p.summary, /return path back to home/);
  const rtl = plan("ardupilot", "plane", { action: "rtl" });
  assert.deepEqual(rtl.params, { FS_GCS_ENABL: 1, FS_LONG_TIMEOUT: 5, FS_LONG_ACTN: 1, THR_FAILSAFE: 1 });
  assert.equal(rtl.retraceMethod, null);
  assert.equal(plan("ardupilot", "plane", { action: "land" }).params.FS_LONG_ACTN, 5);
  const r = planLostLink("ardupilot", "plane", opts({ action: "retrace_then_land" }));
  assert.equal(r.ok, false, "a fixed-wing cannot land where the path ends");
});

test("PX4: Return or Land on data-link and RC loss, timeout at least 5 s; retrace = RTL_TYPE 2", () => {
  const p = plan("px4", "copter", { gcsTimeoutS: 3 });
  assert.deepEqual(p.params, { NAV_DLL_ACT: 2, COM_DL_LOSS_T: 5, NAV_RCL_ACT: 2, RTL_TYPE: 2 });
  assert.equal(p.retraceSupported, true);
  assert.equal(p.retraceMethod, "px4-mission-reverse");
  assert.deepEqual(plan("px4", "plane").params, { NAV_DLL_ACT: 2, COM_DL_LOSS_T: 5, NAV_RCL_ACT: 2, RTL_TYPE: 2 });
  const rtl = plan("px4", "copter", { action: "rtl" });
  assert.deepEqual(rtl.params, { NAV_DLL_ACT: 2, COM_DL_LOSS_T: 5, NAV_RCL_ACT: 2 }, "RTL_TYPE untouched without retrace");
  assert.equal(rtl.retraceSupported, false);
  assert.equal(plan("px4", "copter", { action: "land" }).params.NAV_DLL_ACT, 3);
  assert.equal(planLostLink("px4", "copter", opts({ action: "retrace_then_land" })).ok, false);
  assert.equal(planLostLink("px4", "rover", opts()).ok, false);
});

test("VTOL: retrace refused clearly on both autopilots; a plain return is still offered", () => {
  for (const ap of ["ardupilot", "px4"] as const) {
    const r = planLostLink(ap, "plane", opts(), { vtol: true });
    assert.equal(r.ok, false, ap);
    assert.match((r as any).error, /VTOL/);
    assert.equal(planLostLink(ap, "plane", opts({ action: "rtl" }), { vtol: true }).ok, true, ap);
  }
  assert.equal(isVtolMavType(20), true);
  assert.equal(isVtolMavType(1), false);
  assert.equal(isVtolMavType(2), false);
});

test("unknown autopilot or vehicle type is refused, never guessed", () => {
  assert.equal(planLostLink(null, "copter", opts()).ok, false);
  assert.equal(planLostLink("ardupilot", null, opts()).ok, false);
  assert.equal(vehicleClassFromMavType(12), null, "submarine");
  assert.equal(vehicleClassFromMavType(15), "copter", "tricopter");
  assert.equal(vehicleClassFromMavType(13), "copter", "hexarotor");
  assert.equal(vehicleClassFromMavType(10), "rover");
  assert.equal(vehicleClassFromMavType(1), "plane");
});

test("options are validated", () => {
  assert.equal(parseLostLinkOptions({ action: "explode" }).ok, false);
  assert.equal(parseLostLinkOptions({ gcsTimeoutS: 1 }).ok, false);
  assert.equal(parseLostLinkOptions({ gcsTimeoutS: "abc" }).ok, false);
  const d = parseLostLinkOptions({});
  assert.ok(d.ok);
  assert.deepEqual((d as any).options, { action: "retrace_then_rtl", gcsTimeoutS: 5, rcLoss: true, pilotHasRc: false });
});

// --- routes ---------------------------------------------------------------------

const dataDir = mkdtempSync(path.join(tmpdir(), "mouse-lostlink-"));
const PW = {
  admin: `A1-${randomBytes(12).toString("hex")}`,
  operator: `O1-${randomBytes(12).toString("hex")}`,
  viewer: `V1-${randomBytes(12).toString("hex")}`,
};
const CONN = "tcp:127.0.0.1:5760";
let server: Server;
let base = "";
let hal: typeof import("../../server/hal");
let admin = "";
let operator = "";
let viewer = "";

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
  operator = await login("operator");
  viewer = await login("viewer");
});

after(async () => {
  try {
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

const copterParams = () => ({ FS_GCS_ENABLE: 0, FS_GCS_TIMEOUT: 5, FS_THR_ENABLE: 1, SRTL_POINTS: 300, FS_OPTIONS: 16 | 32 });

test("route: applies the copter plan on a disarmed vehicle and reads as configured afterwards", async () => {
  const fake = new hal.FakeVehicleAdapter({ connection: CONN, params: copterParams(), mavType: 2 });
  hal.setVehicleAdapter(fake);
  const q = `connectionString=${encodeURIComponent(CONN)}`;
  const before = await call("GET", `/api/mavlink/failsafe/lost-link?${q}`, { token: operator });
  assert.equal(before.status, 200, before.text);
  assert.equal(before.json.configured, false);
  assert.ok(before.json.mismatches.includes("FS_GCS_ENABLE"));
  assert.ok(before.json.mismatches.includes("FS_OPTIONS"));

  const put = await call("POST", "/api/mavlink/failsafe/lost-link", { token: admin, body: { connectionString: CONN } });
  assert.equal(put.status, 200, put.text);
  assert.equal(put.json.success, true);
  assert.equal(fake.params.get("FS_GCS_ENABLE"), 3);
  assert.equal(fake.params.get("FS_THR_ENABLE"), 4);
  assert.equal(fake.params.get("FS_OPTIONS"), 32, "only bit 4 cleared");
  assert.match(put.json.heartbeatNote, /telemetry stream/);

  const after = await call("GET", `/api/mavlink/failsafe/lost-link?${q}`, { token: operator });
  assert.equal(after.json.configured, true, JSON.stringify(after.json.mismatches));
});

test("route: refuses an armed vehicle and writes nothing", async () => {
  const fake = new hal.FakeVehicleAdapter({ connection: CONN, params: copterParams(), mavType: 2, armed: true });
  hal.setVehicleAdapter(fake);
  const r = await call("POST", "/api/mavlink/failsafe/lost-link", { token: admin, body: { connectionString: CONN } });
  assert.equal(r.status, 409);
  assert.equal(fake.params.get("FS_GCS_ENABLE"), 0);
});

test("route: dry run plans for PX4 without writing", async () => {
  const fake = new hal.FakeVehicleAdapter({ connection: CONN, autopilot: "px4", params: { NAV_DLL_ACT: 0, COM_DL_LOSS_T: 10, NAV_RCL_ACT: 2 }, mavType: 2 });
  hal.setVehicleAdapter(fake);
  const r = await call("POST", "/api/mavlink/failsafe/lost-link", { token: admin, body: { connectionString: CONN, dryRun: true } });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.plan.params, { NAV_DLL_ACT: 2, COM_DL_LOSS_T: 5, NAV_RCL_ACT: 2, RTL_TYPE: 2 });
  assert.equal(fake.params.get("NAV_DLL_ACT"), 0);
});

test("route: a parameter the vehicle does not have is reported, not hidden", async () => {
  const params: Record<string, number> = copterParams();
  delete params.SRTL_POINTS; // e.g. firmware built without SmartRTL
  const fake = new hal.FakeVehicleAdapter({ connection: CONN, params, mavType: 2 });
  hal.setVehicleAdapter(fake);
  const r = await call("POST", "/api/mavlink/failsafe/lost-link", { token: admin, body: { connectionString: CONN } });
  assert.equal(r.status, 502);
  assert.equal(r.json.success, false);
  assert.deepEqual(r.json.failed.map((f: any) => f.name), ["SRTL_POINTS"]);
});

test("route: permissions (system_settings to write, as for airframes) and input checks", async () => {
  hal.setVehicleAdapter(new hal.FakeVehicleAdapter({ connection: CONN, params: copterParams(), mavType: 2 }));
  const w = await call("POST", "/api/mavlink/failsafe/lost-link", { token: viewer, body: { connectionString: CONN } });
  assert.equal(w.status, 403);
  const anon = await call("GET", `/api/mavlink/failsafe/lost-link?connectionString=${encodeURIComponent(CONN)}`);
  assert.equal(anon.status, 401);
  const bad = await call("POST", "/api/mavlink/failsafe/lost-link", { token: admin, body: { connectionString: CONN, action: "flip" } });
  assert.equal(bad.status, 400);
  const sub = new hal.FakeVehicleAdapter({ connection: CONN, params: copterParams(), mavType: 12 });
  hal.setVehicleAdapter(sub);
  const r = await call("POST", "/api/mavlink/failsafe/lost-link", { token: admin, body: { connectionString: CONN } });
  assert.equal(r.status, 422);
});

test("LOST-LINK-b: which ground-station system IDs count (ArduPilot GCS.cpp rule)", () => {
  assert.equal(gcsSysidAccepts(255, 0), true, "default");
  assert.equal(gcsSysidAccepts(255, null), true);
  assert.equal(gcsSysidAccepts(254, 0), false);
  assert.equal(gcsSysidAccepts(250, 255), true, "range includes 255");
  assert.equal(gcsSysidAccepts(250, 254), false, "range excludes 255");
  assert.equal(gcsSysidAccepts(255, 255), true, "HI equal: single ID");
  assert.equal(gcsSysidAccepts(254, 200), false, "HI below: single ID only");
  assert.equal(checkGcsHeartbeat(255, 0).warning, null);
  assert.match(checkGcsHeartbeat(254, 0).warning!, /only system ID 254/);
  assert.match(checkGcsHeartbeat(250, 254).warning!, /250-254/);
  assert.equal(checkGcsHeartbeat(null, null).accepted, null);
});

test("route: a vehicle that ignores system 255 is reported, not configured, and its ID is left alone", async () => {
  const fake = new hal.FakeVehicleAdapter({
    connection: CONN,
    params: { ...copterParams(), FS_GCS_ENABLE: 3, FS_THR_ENABLE: 4, FS_OPTIONS: 32, MAV_GCS_SYSID: 254, MAV_GCS_SYSID_HI: 0 },
    mavType: 2,
  });
  hal.setVehicleAdapter(fake);
  const q = `connectionString=${encodeURIComponent(CONN)}`;
  const st = await call("GET", `/api/mavlink/failsafe/lost-link?${q}`, { token: operator });
  assert.equal(st.status, 200, st.text);
  assert.deepEqual(st.json.mismatches, []);
  assert.equal(st.json.configured, false, "the failsafe would never arm from this server");
  assert.equal(st.json.gcsHeartbeat.accepted, false);
  assert.match(st.json.gcsHeartbeat.warning, /MAV_GCS_SYSID/);

  const put = await call("POST", "/api/mavlink/failsafe/lost-link", { token: admin, body: { connectionString: CONN } });
  assert.equal(put.status, 200, put.text);
  assert.equal(put.json.gcsHeartbeat.accepted, false);
  assert.equal(fake.params.get("MAV_GCS_SYSID"), 254, "never rewritten: other ground stations may rely on it");

  fake.params.set("MAV_GCS_SYSID", 250);
  fake.params.set("MAV_GCS_SYSID_HI", 255);
  const ok = await call("GET", `/api/mavlink/failsafe/lost-link?${q}`, { token: operator });
  assert.equal(ok.json.gcsHeartbeat.accepted, true);
  assert.equal(ok.json.configured, true);
});

test("route: older firmware (SYSID_MYGCS) is read too", async () => {
  const fake = new hal.FakeVehicleAdapter({
    connection: CONN,
    params: { ...copterParams(), FS_GCS_ENABLE: 3, FS_THR_ENABLE: 4, FS_OPTIONS: 32, SYSID_MYGCS: 253 },
    mavType: 2,
  });
  hal.setVehicleAdapter(fake);
  const st = await call("GET", `/api/mavlink/failsafe/lost-link?connectionString=${encodeURIComponent(CONN)}`, { token: operator });
  assert.equal(st.json.gcsHeartbeat.sysid, 253);
  assert.equal(st.json.configured, false);
});
