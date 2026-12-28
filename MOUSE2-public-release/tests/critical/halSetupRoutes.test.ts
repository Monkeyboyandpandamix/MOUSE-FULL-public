/**
 * HAL step 2: the control, command, link and configuration routes go through
 * the vehicle adapter. Runs the real Express app with FakeVehicleAdapters
 * installed (one as the default, one assigned to a second connection), so no
 * bridge is spawned for vehicle calls. Covers the calibration and airframe
 * workflows' behaviour (disarmed check, order of writes, failures, state).
 */
import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { detectAirframe, MOTOR_MATRIX_SCRIPT_NAME } from "../../shared/airframe";
import { removeAtExit } from "./support/removeAtExit";

const dataDir = mkdtempSync(path.join(tmpdir(), "mouse-hal2-"));
// Random per run; never printed.
const PW = {
  admin: `A1-${randomBytes(12).toString("hex")}`,
  operator: `O1-${randomBytes(12).toString("hex")}`,
  viewer: `V1-${randomBytes(12).toString("hex")}`,
};
const CONN = "tcp:127.0.0.1:5760";
const CONN2 = "tcp:127.0.0.1:5770";
const NOBODY = "tcp:127.0.0.1:5999";

const FRAME_PARAMS = {
  FRAME_CLASS: 1, FRAME_TYPE: 1, MOT_PWM_TYPE: 0, SCR_ENABLE: 0,
  SERVO1_FUNCTION: 33, SERVO2_FUNCTION: 34, SERVO3_FUNCTION: 35, SERVO4_FUNCTION: 36,
};

let server: Server;
let base = "";
let hal: typeof import("../../server/hal");
let fake: import("../../server/hal").FakeVehicleAdapter;
let fake2: import("../../server/hal").FakeVehicleAdapter;
const tokens = { admin: "", operator: "", viewer: "" };

before(async () => {
  Object.assign(process.env, {
    DATA_DIR: dataDir,
    DEFAULT_ADMIN_PASSWORD: PW.admin,
    DEFAULT_OPERATOR_PASSWORD: PW.operator,
    DEFAULT_VIEWER_PASSWORD: PW.viewer,
    NODE_ENV: "test",
  });
  for (const k of Object.keys(process.env)) {
    if (/^(FIREBASE_|GOOGLE_|GCLOUD_|MOUSE_TELEMETRY_STREAMS|MOUSE_MAVLINK_SIGNING_KEY|MOUSE_MAX_TAKEOFF_ALT_M|MOUSE_ABORT_MODE)/.test(k)) delete process.env[k];
  }
  const { createApp } = await import("../../server/app");
  const { httpServer } = await createApp();
  server = httpServer;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  hal = await import("../../server/hal");
  const noValidator = async () => ({ ok: true as const, data: { valid: true as const, count: 0, items: 0 } });
  fake = new hal.FakeVehicleAdapter({
    connection: CONN,
    params: { FENCE_MARGIN: 2, SERIAL1_PROTOCOL: 2, CAN_P1_DRIVER: 0, CAN_D1_PROTOCOL: 0, ...FRAME_PARAMS },
    autopilotVersion: { version: "4.7.3", capabilities: 8192 + 32 },
    validator: noValidator,
  });
  // A second vehicle, PX4, with no frame parameters, on its own connection.
  fake2 = new hal.FakeVehicleAdapter({ connection: CONN2, autopilot: "px4", params: { FENCE_MARGIN: 2 }, validator: noValidator });
  // createApp installed the bridge adapter as the default; the routes must now use these.
  hal.setVehicleAdapter(fake);
  hal.vehicleAdapters.assignConnection(CONN2, fake2);
  for (const role of ["admin", "operator", "viewer"] as const) {
    const r = await call("POST", "/api/auth/login", { body: { username: role, password: PW[role] } });
    assert.equal(r.status, 200, `login ${role}`);
    tokens[role] = r.json.sessionToken;
  }
});

beforeEach(async () => {
  const { commandLeases } = await import("../../server/routes/shared");
  commandLeases.clear();
  const { __resetCommandRateLimitForTests } = await import("../../server/rateLimit");
  __resetCommandRateLimitForTests();
  fake.armed = false;
  fake2.armed = false;
});

after(async () => {
  try {
    hal?.vehicleAdapters.clearAssignments();
    server?.closeAllConnections?.();
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    removeAtExit(dataDir);
  } finally {
    setImmediate(() => process.exit(process.exitCode ?? 0));
  }
});

async function call(method: string, p: string, opts: { role?: keyof typeof tokens; body?: unknown } = {}) {
  const headers: Record<string, string> = {};
  if (opts.role) headers["x-session-token"] = tokens[opts.role];
  let body: string | undefined;
  if (opts.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(opts.body);
  }
  const res = await fetch(base + p, { method, headers, body });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json, text };
}

const callsSince = (a: { calls: Array<[string, string]> }, n: number) => a.calls.slice(n).map((c) => c[0]);
const calibration = async () => (await call("GET", "/api/mavlink/calibration/status", { role: "operator" })).json.calibration;

// ---- calibration ----------------------------------------------------------------

test("calibration start: disarmed check first, then the adapter; the state follows the answer", async () => {
  const n = fake.calls.length;
  const r = await call("POST", "/api/mavlink/calibration/start", { role: "operator", body: { connectionString: CONN, mode: "level" } });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json, { success: true, mode: "level", ack: 0 });
  assert.deepEqual(callsSince(fake, n), ["sendCommand", "startCalibration"], "require_disarmed, then the calibration");
  assert.equal(fake.calibrations.at(-1), "level");
  const state = await calibration();
  assert.equal(state.level.status, "completed");
  assert.equal(state.level.message, "Calibration accepted");
  assert.equal(state.level.ack, 0);
});

test("calibration start is refused on an armed or silent vehicle, and nothing is sent", async () => {
  fake.armed = true;
  const before = fake.calibrations.length;
  const prior = (await calibration()).compass.status;
  const armed = await call("POST", "/api/mavlink/calibration/start", { role: "operator", body: { connectionString: CONN, mode: "compass" } });
  assert.equal(armed.status, 409);
  assert.deepEqual(armed.json, { success: false, error: "Vehicle is armed: disarm it first" });
  assert.equal(fake.calibrations.length, before);
  assert.equal((await calibration()).compass.status, prior, "a refused start does not mark the calibration running");

  const nobody = await call("POST", "/api/mavlink/calibration/start", { role: "operator", body: { connectionString: NOBODY, mode: "compass" } });
  assert.equal(nobody.status, 409);
  assert.match(nobody.json.error, /No heartbeat/);
  assert.equal(fake.calibrations.length, before);
});

test("calibration start validates the request before contacting the vehicle", async () => {
  const n = fake.calls.length;
  const badMode = await call("POST", "/api/mavlink/calibration/start", { role: "operator", body: { connectionString: CONN, mode: "magic" } });
  assert.equal(badMode.status, 400);
  assert.equal(badMode.json.error, "mode must be compass|accel|radio|esc|gyro|baro|level");
  const noConn = await call("POST", "/api/mavlink/calibration/start", { role: "operator", body: { mode: "level" } });
  assert.equal(noConn.status, 400);
  assert.equal(noConn.json.error, "connectionString is required");
  const viewer = await call("POST", "/api/mavlink/calibration/start", { role: "viewer", body: { connectionString: CONN, mode: "level" } });
  assert.equal(viewer.status, 403);
  assert.equal(fake.calls.length, n, "no vehicle call for a refused request");
});

test("a calibration the vehicle refuses is reported and recorded as failed", async () => {
  fake.refuseNext("startCalibration", "Vehicle did not accept calibration: MAV_RESULT_DENIED");
  const r = await call("POST", "/api/mavlink/calibration/start", { role: "operator", body: { connectionString: CONN, mode: "gyro" } });
  assert.equal(r.status, 500);
  assert.deepEqual(r.json, { success: false, error: "Vehicle did not accept calibration: MAV_RESULT_DENIED" });
  const state = await calibration();
  assert.equal(state.gyro.status, "failed");
  assert.equal(state.gyro.message, "Vehicle did not accept calibration: MAV_RESULT_DENIED");
});

test("ESC calibration goes through the same disarmed check and is recorded", async () => {
  const r = await call("POST", "/api/mavlink/calibration/start", { role: "operator", body: { connectionString: CONN, mode: "esc" } });
  assert.equal(r.status, 200, r.text);
  assert.equal(fake.params.get("ESC_CALIBRATION"), 3);
  assert.equal((await calibration()).esc.status, "completed");
});

test("with no answer from the calibration bridge, the old default messages are kept", async () => {
  // Delegates to fake2 except the calibration calls, which print nothing usable.
  const silent: any = new Proxy(fake2, {
    get: (t, prop) =>
      prop === "startCalibration" || prop === "cancelCalibration"
        ? async () => ({ ok: false, reason: "invalid-response", error: null })
        : typeof (t as any)[prop] === "function" ? (t as any)[prop].bind(t) : (t as any)[prop],
  });
  hal.vehicleAdapters.assignConnection(CONN2, silent);
  try {
    const start = await call("POST", "/api/mavlink/calibration/start", { role: "operator", body: { connectionString: CONN2, mode: "baro" } });
    assert.equal(start.status, 500);
    assert.equal(start.json.error, "Invalid calibration bridge response");
    assert.equal((await calibration()).baro.message, "Invalid calibration bridge response");
    const cancel = await call("POST", "/api/mavlink/calibration/cancel", { role: "operator", body: { connectionString: CONN2 } });
    assert.equal(cancel.status, 500);
    assert.equal(cancel.json.error, "Invalid calibration bridge response");
  } finally {
    hal.vehicleAdapters.assignConnection(CONN2, fake2);
  }
});

test("calibration cancel resets every mode; a refusal is reported", async () => {
  const before = fake.cancels;
  const r = await call("POST", "/api/mavlink/calibration/cancel", { role: "operator", body: { connectionString: CONN } });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json, { success: true, ack: 0 });
  assert.equal(fake.cancels, before + 1);
  const state = await calibration();
  for (const m of ["compass", "accel", "radio", "esc", "gyro", "baro", "level"]) {
    assert.equal(state[m].status, "idle", m);
    assert.equal(state[m].message, "Cancelled/reset", m);
  }
  fake.refuseNext("cancelCalibration", "link dropped");
  const refused = await call("POST", "/api/mavlink/calibration/cancel", { role: "operator", body: { connectionString: CONN } });
  assert.equal(refused.status, 500);
  assert.equal(refused.json.error, "link dropped");
});

// ---- airframe -------------------------------------------------------------------

test("airframe detect reads the frame through the adapter; a vehicle without FRAME_CLASS gets 502", async () => {
  const r = await call("GET", `/api/mavlink/airframe/detect?connectionString=${encodeURIComponent(CONN)}`, { role: "operator" });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.airframe, detectAirframe(FRAME_PARAMS));
  assert.equal(r.json.mavType, 2);
  assert.ok(Array.isArray(r.json.missingParams) && r.json.missingParams.includes("SERVO5_FUNCTION"));
  const px4 = await call("GET", `/api/mavlink/airframe/detect?connectionString=${encodeURIComponent(CONN2)}`, { role: "operator" });
  assert.equal(px4.status, 502);
  assert.match(px4.json.error, /FRAME_CLASS could not be read/);
  const viewer = await call("GET", `/api/mavlink/airframe/detect?connectionString=${encodeURIComponent(CONN)}`, { role: "viewer" });
  assert.equal(viewer.status, 403);
});

test("airframe apply writes the profile on a disarmed vehicle and leaves an armed one alone", async () => {
  fake.params.set("FRAME_TYPE", 1);
  fake.armed = true;
  const n = fake.calls.length;
  const armed = await call("POST", "/api/mavlink/airframe/apply", { role: "operator", body: { connectionString: CONN, profileId: "quad_plus", rebootAfter: false } });
  assert.equal(armed.status, 409);
  assert.equal(armed.json.error, "Vehicle is armed: disarm it first");
  assert.deepEqual(callsSince(fake, n), ["sendCommand"], "only the disarmed check");
  assert.equal(fake.params.get("FRAME_TYPE"), 1);

  fake.armed = false;
  const reboots = fake.reboots;
  const ok = await call("POST", "/api/mavlink/airframe/apply", { role: "operator", body: { connectionString: CONN, profileId: "quad_plus", rebootAfter: false } });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.json.success, true);
  assert.deepEqual(ok.json.applied, [{ name: "FRAME_CLASS", value: 1 }, { name: "FRAME_TYPE", value: 0 }]);
  assert.deepEqual(ok.json.failed, []);
  assert.equal(ok.json.reboot, null);
  assert.equal(ok.json.script, null);
  assert.equal(fake.params.get("FRAME_TYPE"), 0);
  assert.equal(fake.reboots, reboots, "rebootAfter false: no reboot");
});

test("a scripting-matrix airframe uploads its script before any parameter, then reboots", async () => {
  const n = fake.calls.length;
  const reboots = fake.reboots;
  const r = await call("POST", "/api/mavlink/airframe/apply", { role: "operator", body: { connectionString: CONN, profileId: "penta" } });
  assert.equal(r.status, 200, r.text);
  const order = callsSince(fake, n);
  assert.deepEqual(order.slice(0, 2), ["sendCommand", "uploadScript"], "disarmed check, then the script");
  assert.ok(order.indexOf("setParam") > order.indexOf("uploadScript"));
  assert.equal(order.at(-1), "sendCommand", "the reboot comes last");
  assert.equal(r.json.script.remotePath, `/APM/scripts/${MOTOR_MATRIX_SCRIPT_NAME}`);
  assert.ok(fake.scripts.get(`/APM/scripts/${MOTOR_MATRIX_SCRIPT_NAME}`)?.length, "the generated Lua is on the vehicle");
  assert.deepEqual(r.json.reboot, { success: true });
  assert.equal(fake.reboots, reboots + 1);
  assert.equal(fake.params.get("FRAME_CLASS"), 15);
});

test("a failed script upload changes nothing; a failed parameter write blocks the reboot", async () => {
  fake.params.set("FRAME_CLASS", 1);
  fake.refuseNext("uploadScript", "MAVFTP upload to /APM/scripts/x failed (code 2)");
  const n = fake.calls.length;
  const up = await call("POST", "/api/mavlink/airframe/apply", { role: "operator", body: { connectionString: CONN, profileId: "penta" } });
  assert.equal(up.status, 502);
  assert.equal(
    up.json.error,
    "Motor-matrix script upload failed, nothing was changed: MAVFTP upload to /APM/scripts/x failed (code 2). " +
      "Copy the script (GET /api/mavlink/airframe/profiles) to the SD card's APM/scripts/ folder, then apply again.",
  );
  assert.ok(!callsSince(fake, n).includes("setParam"));
  assert.equal(fake.params.get("FRAME_CLASS"), 1);

  const reboots = fake.reboots;
  fake.refuseNext("setParam", "Timed out waiting for ack on FRAME_CLASS");
  const partial = await call("POST", "/api/mavlink/airframe/apply", { role: "operator", body: { connectionString: CONN, profileId: "quad_x" } });
  assert.equal(partial.status, 200, partial.text);
  assert.deepEqual(partial.json.failed, [{ name: "FRAME_CLASS", value: 1, error: "Timed out waiting for ack on FRAME_CLASS" }]);
  assert.deepEqual(partial.json.reboot, { success: false, error: "not rebooted: some parameters failed to write" });
  assert.equal(fake.reboots, reboots);
});

test("airframe reconfigure applies the optional hardware profiles and reports unknown ones", async () => {
  const r = await call("POST", "/api/mavlink/airframe/reconfigure", {
    role: "operator",
    body: { connectionString: CONN, profileId: "quad_x", optionalProfiles: ["dronecan_core", "nope"], rebootAfter: false },
  });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.optionalApplied, [
    { profileId: "dronecan_core", name: "CAN_P1_DRIVER", value: 1 },
    { profileId: "dronecan_core", name: "CAN_D1_PROTOCOL", value: 1 },
  ]);
  assert.deepEqual(r.json.optionalFailed, [{ profileId: "nope", name: "*", value: 0, error: "profile not found" }]);
  assert.equal(r.json.reboot, null);
  assert.equal(fake.params.get("CAN_P1_DRIVER"), 1);
});

// ---- control, commands, links, params, firmware ----------------------------------

test("vehicle actions and dispatched commands go through the adapter", async () => {
  const arm = await call("POST", "/api/mavlink/vehicle/action", { role: "operator", body: { connectionString: CONN, action: "arm" } });
  assert.equal(arm.status, 200, arm.text);
  assert.equal(arm.json.result.ack, 0);
  assert.equal(fake.armed, true);
  fake.refuseNext("sendCommand", "Vehicle did not accept disarm: MAV_RESULT_DENIED");
  const refused = await call("POST", "/api/mavlink/vehicle/action", { role: "operator", body: { connectionString: CONN, action: "disarm" } });
  assert.equal(refused.status, 500);
  assert.deepEqual(refused.json, { success: false, error: "Vehicle did not accept disarm: MAV_RESULT_DENIED" });
  assert.equal(fake.armed, true);

  const rtl = await call("POST", "/api/commands/dispatch", { role: "operator", body: { commandType: "rtl", connectionString: CONN } });
  assert.equal(rtl.status, 200, rtl.text);
  assert.equal(rtl.json.success, true);
  assert.equal(rtl.json.command.status, "acked");

  const show = await call("POST", "/api/commands/dispatch", { role: "operator", body: { commandType: "terminal", command: "mavlink_shell 'param show FENCE_MARGIN'", connectionString: CONN } });
  assert.equal(show.status, 200, show.text);
  assert.deepEqual(show.json.command.result, { name: "FENCE_MARGIN", value: 2 });
  // A terminal param set is still refused on an armed vehicle.
  const set = await call("POST", "/api/commands/dispatch", { role: "operator", body: { commandType: "terminal", command: "mavlink_shell 'param set FENCE_MARGIN 3'", connectionString: CONN } });
  assert.equal(set.json.success, false);
  assert.equal(set.json.command.result.refused, "not_disarmed");
  assert.equal(fake.params.get("FENCE_MARGIN"), 2);
  fake.armed = false;
  const set2 = await call("POST", "/api/commands/dispatch", { role: "operator", body: { commandType: "terminal", command: "mavlink_shell 'param set FENCE_MARGIN 3'", connectionString: CONN } });
  assert.equal(set2.json.success, true, set2.text);
  assert.deepEqual(set2.json.command.result, { name: "FENCE_MARGIN", requested: 3, value: 3 });
  fake.params.set("FENCE_MARGIN", 2);
});

test("swarm actions reach each connection's own adapter", async () => {
  const n1 = fake.calls.length;
  const n2 = fake2.calls.length;
  const r = await call("POST", "/api/mavlink/swarm/action", { role: "operator", body: { connectionStrings: [CONN, CONN2], action: "set_mode", mode: "loiter" } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.successCount, 2);
  assert.deepEqual(callsSince(fake, n1), ["sendCommand"]);
  assert.deepEqual(callsSince(fake2, n2), ["sendCommand"]);
  const sync = await call("POST", "/api/mavlink/swarm/sync-action", { role: "operator", body: { connectionStrings: [CONN, NOBODY], action: "arm" } });
  assert.equal(sync.json.success, false);
  assert.equal(sync.json.error, "1 of 2 vehicles did not accept arm");
});

test("gimbal, SiK and parameter routes read and write through the adapter", async () => {
  const gimbal = await call("POST", "/api/mavlink/command", { role: "operator", body: { command: "gimbal_control", params: { pitch: -30, yaw: 5 }, connectionString: CONN } });
  assert.equal(gimbal.status, 200, gimbal.text);
  assert.deepEqual(gimbal.json, { success: true, command: "gimbal_control", pitch: -30, yaw: 5, ack: 0, hardware: true });

  const sik = await call("GET", `/api/mavlink/radio-sik/status?connectionString=${encodeURIComponent(CONN)}&serialPort=1`, { role: "operator" });
  assert.equal(sik.status, 200, sik.text);
  assert.equal(sik.json.values.SERIAL1_PROTOCOL, 2);
  assert.equal(sik.json.values.SERIAL1_BAUD, null, "a parameter the vehicle does not have reads as null");

  const q = encodeURIComponent(CONN);
  const list = await call("GET", `/api/mavlink/params?connectionString=${q}`, { role: "operator" });
  assert.equal(list.status, 200, list.text);
  assert.ok(list.json.params.some((p: any) => p.name === "FENCE_MARGIN" && p.value === 2));
  const one = await call("GET", `/api/mavlink/params/FENCE_MARGIN?connectionString=${q}`, { role: "operator" });
  assert.equal(one.json.value, 2);
  const missing = await call("GET", `/api/mavlink/params/NO_SUCH_P?connectionString=${q}`, { role: "operator" });
  assert.equal(missing.status, 404);
  assert.equal(missing.json.error, "Parameter not found or timed out: NO_SUCH_P");
  const patch = await call("PATCH", "/api/mavlink/params/FENCE_MARGIN", { role: "operator", body: { connectionString: CONN, value: 4 } });
  assert.equal(patch.status, 200, patch.text);
  assert.equal(fake.params.get("FENCE_MARGIN"), 4);
  fake.params.set("FENCE_MARGIN", 2);
});

test("firmware detection reports the version the vehicle sent, and degrades when it sends none", async () => {
  const q = encodeURIComponent(CONN);
  const r = await call("GET", `/api/mavlink/inspector/firmware?connectionString=${q}`, { role: "operator" });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.firmware.version, "4.7.3");
  assert.equal(r.json.firmware.versionStatus, "ok");
  assert.deepEqual(r.json.firmware.protocolFlags, ["FTP", "MAVLINK2"]);
  assert.equal(r.json.capabilities.id, "ardupilot");
  assert.equal(r.json.profile.autopilot, "ardupilot");
  assert.equal(r.json.profile.firmwareVersion, "4.7.3");

  const px4 = await call("GET", `/api/mavlink/inspector/firmware?connectionString=${encodeURIComponent(CONN2)}`, { role: "operator" });
  assert.equal(px4.status, 200, px4.text);
  assert.equal(px4.json.firmware.autopilot, "px4");
  assert.equal(px4.json.firmware.version, null);
  assert.equal(px4.json.firmware.versionStatus, "not-answered");
  assert.equal(px4.json.firmware.protocolFlags, null);
  assert.equal("firmwareVersion" in px4.json.profile, false, "no version is invented");

  const nobody = await call("GET", `/api/mavlink/inspector/firmware?connectionString=${encodeURIComponent(NOBODY)}`, { role: "operator" });
  assert.equal(nobody.status, 502);
  assert.match(nobody.json.error, /No heartbeat/);
  const viewer = await call("GET", `/api/mavlink/inspector/firmware?connectionString=${q}`, { role: "viewer" });
  assert.equal(viewer.status, 403);
  const snap = await call("GET", `/api/mavlink/inspector/snapshot?connectionString=${q}`, { role: "operator" });
  assert.equal(snap.json.snapshot.heartbeat.autopilot, 3);
});

test("PARAM-ARMED: while armed only tuning parameters can be written; a file with others is refused whole", async () => {
  fake.params.set("ATC_RAT_RLL_P", 0.135);
  fake.params.set("ATC_RAT_PIT_P", 0.135);
  fake.armed = true;
  const tune = await call("PATCH", "/api/mavlink/params/ATC_RAT_RLL_P", { role: "operator", body: { connectionString: CONN, value: 0.14 } });
  assert.equal(tune.status, 200, tune.text);
  assert.equal(fake.params.get("ATC_RAT_RLL_P"), 0.14, "a gain can be tuned in flight");

  const n = fake.calls.length;
  const fence = await call("PATCH", "/api/mavlink/params/FENCE_MARGIN", { role: "operator", body: { connectionString: CONN, value: 9 } });
  assert.equal(fence.status, 409, fence.text);
  assert.match(fence.json.error, /FENCE_MARGIN can only be changed while the vehicle is disarmed/);
  assert.deepEqual(callsSince(fake, n), ["sendCommand"], "only the disarmed check reached the vehicle");
  assert.equal(fake.params.get("FENCE_MARGIN"), 2);

  const file = await call("POST", "/api/mavlink/params/import", {
    role: "operator",
    body: { connectionString: CONN, params: [{ name: "ATC_RAT_PIT_P", value: 0.15 }, { name: "FENCE_MARGIN", value: 9 }] },
  });
  assert.equal(file.status, 409, file.text);
  assert.deepEqual(file.json.needsDisarmed, ["FENCE_MARGIN"]);
  assert.equal(fake.params.get("FENCE_MARGIN"), 2, "nothing from the file was written");
  assert.equal(fake.params.get("ATC_RAT_PIT_P"), 0.135);

  const tuneFile = await call("POST", "/api/mavlink/params/import", {
    role: "operator",
    body: { connectionString: CONN, params: [{ name: "ATC_RAT_PIT_P", value: 0.15 }] },
  });
  assert.equal(tuneFile.status, 200, tuneFile.text);
  assert.equal(tuneFile.json.applied.length, 1);

  fake.armed = false;
  const disarmed = await call("PATCH", "/api/mavlink/params/FENCE_MARGIN", { role: "operator", body: { connectionString: CONN, value: 3 } });
  assert.equal(disarmed.status, 200, disarmed.text);
  fake.params.set("FENCE_MARGIN", 2);
  fake.params.delete("ATC_RAT_PIT_P");
  fake.params.delete("ATC_RAT_RLL_P");
});
