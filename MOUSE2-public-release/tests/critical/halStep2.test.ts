/**
 * HAL step 2 unit tests: adapter selection per drone/connection, firmware
 * version from AUTOPILOT_VERSION, the old runner result shape, and the bridge
 * adapter's setup calls (argv and output parsing, with safeSpawn's spawner
 * replaced so no process starts).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { VehicleAdapterRegistry } from "../../server/hal/registry";
import { FakeVehicleAdapter } from "../../server/hal/fakeAdapter";
import { BridgeVehicleAdapter, firmwareInfoFromIdentity, identityFromHeartbeat, vehicleActionArgs } from "../../server/hal/bridgeAdapter";
import { protocolCapabilityFlags } from "../../server/hal/capabilities";
import { asLegacyResult } from "../../server/hal/legacy";
import { profileFromIdentity, readHardwareProfile } from "../../server/hal/profile";
import { __setSpawnerForTests } from "../../server/bridge";

const noValidator = async () => ({ ok: true as const, data: { valid: true as const, count: 0, items: 0 } });
const mkFake = (connection = "tcp:127.0.0.1:5760") => new FakeVehicleAdapter({ connection, validator: noValidator });

test("adapter selection: drone, then connection, then connection type, then the default", () => {
  const def = mkFake();
  const reg = new VehicleAdapterRegistry(() => def);
  assert.equal(reg.resolve(), def);
  assert.equal(reg.resolve("tcp:127.0.0.1:5770"), def, "nothing assigned: the default, as before");
  const byConn = mkFake("tcp:127.0.0.1:5770");
  const byDrone = mkFake("tcp:127.0.0.1:5780");
  reg.assignConnection(" tcp:127.0.0.1:5770 ", byConn);
  reg.assignDrone("drone-1", byDrone);
  assert.equal(reg.resolve("tcp:127.0.0.1:5770"), byConn);
  assert.equal(reg.resolve({ connectionString: "tcp:127.0.0.1:5770", droneId: "drone-1" }), byDrone, "a drone's own adapter wins");
  assert.equal(reg.resolve({ droneId: "drone-2", connectionString: "tcp:127.0.0.1:5790" }), def);
  assert.equal(reg.resolve({ connectionType: "mavlink" }), def, "mavlink is the default adapter");
  assert.equal(reg.resolve({ connectionType: "something-else" }), def, "an unregistered type gets the default, never a guess");
  const other = mkFake();
  reg.registerConnectionType("ros2", () => other);
  assert.equal(reg.resolve({ connectionType: "ROS2" }), other);
  reg.registerConnectionType("mavlink", () => other);
  assert.equal(reg.resolve({ connectionType: "mavlink" }), def, "mavlink cannot be re-pointed away from the default");
  const replaced = mkFake();
  assert.equal(reg.setDefault(replaced), def);
  assert.equal(reg.resolve(), replaced);
  assert.equal(reg.assignConnection("tcp:127.0.0.1:5770", null), byConn, "unassigning returns the previous adapter");
  assert.equal(reg.resolve("tcp:127.0.0.1:5770"), replaced);
  reg.clearAssignments();
  assert.equal(reg.resolve({ droneId: "drone-1" }), replaced);
  assert.equal(reg.resolve({ connectionType: "ros2" }), replaced);
  assert.throws(() => reg.assignConnection("  ", byConn), /non-empty/);
});

test("firmware info: version and flags only from what the vehicle sent", () => {
  const ap = identityFromHeartbeat({ autopilot: 3, type: 2, baseMode: 81 });
  const full = firmwareInfoFromIdentity(
    ap,
    { version: "4.7.3", versionType: "official", capabilities: 8192 + 4 + 32, customVersion: "a1b2c3d4", boardVersion: 0, vendorId: 4660, productId: 22136, request: "request_message" },
    "ok",
  );
  assert.equal(full.version, "4.7.3");
  assert.equal(full.versionStatus, "ok");
  assert.equal(full.versionRequest, "request_message");
  assert.deepEqual(full.protocolFlags, ["MISSION_INT", "FTP", "MAVLINK2"]);
  assert.equal(full.autopilotLabel, "ArduPilot");
  assert.equal(full.customVersion, "a1b2c3d4");

  const none = firmwareInfoFromIdentity(ap, null, "not-answered");
  assert.equal(none.version, null);
  assert.equal(none.versionStatus, "not-answered");
  assert.equal(none.protocolFlags, null, "no answer: no flags, not an empty set");

  const zero = firmwareInfoFromIdentity(ap, { version: null, capabilities: 0, request: "request_autopilot_capabilities" }, "no-version");
  assert.equal(zero.versionStatus, "no-version");
  assert.deepEqual(zero.protocolFlags, []);

  const junk = firmwareInfoFromIdentity(ap, { version: "4.7.3; rm -rf /", versionType: "x".repeat(100), capabilities: -1, request: "telnet" }, "ok");
  assert.equal(junk.version, null, "a malformed version is not passed on");
  assert.equal(junk.versionStatus, "no-version");
  assert.equal(junk.protocolCapabilities, null);
  assert.equal(junk.versionRequest, null);

  const gcs = firmwareInfoFromIdentity(identityFromHeartbeat({ autopilot: 8, type: 6 }), { version: "1.0.0" }, "ok");
  assert.equal(gcs.versionStatus, "no-autopilot-heartbeat");
  assert.equal(firmwareInfoFromIdentity(ap).versionStatus, "not-requested");
  assert.equal(protocolCapabilityFlags("x"), null);
  assert.deepEqual(protocolCapabilityFlags(2 ** 33 + 1), ["MISSION_FLOAT"], "bits above 32 do not wrap");
});

test("a detected profile records the reported firmware version, and nothing when there was none", () => {
  const now = new Date("2026-12-08T00:00:00Z");
  const id = identityFromHeartbeat({ autopilot: 3, type: 2, baseMode: 81 });
  assert.equal(profileFromIdentity(id, now, { version: "4.7.3", versionType: "official" })!.firmwareVersion, "4.7.3");
  assert.equal(profileFromIdentity(id, now, { version: "4.8.0", versionType: "beta" })!.firmwareVersion, "4.8.0-beta");
  assert.equal("firmwareVersion" in profileFromIdentity(id, now, { version: null, versionType: null })!, false);
  assert.ok(readHardwareProfile(profileFromIdentity(id, now, { version: "4.7.3", versionType: "official" })), "still a valid stored profile");
});

test("routes moved onto the adapter keep the old runner result shape", () => {
  assert.deepEqual(asLegacyResult({ ok: true, data: { success: true, value: 3 } }), { ok: true, data: { success: true, value: 3 }, error: null });
  assert.deepEqual(asLegacyResult({ ok: false, reason: "rejected", error: "Timed out", data: { success: false, error: "Timed out" } }), {
    ok: false,
    data: { success: false, error: "Timed out" },
    error: "Timed out",
  });
  assert.deepEqual(asLegacyResult({ ok: false, reason: "invalid-response", error: null }), { ok: false, data: null, error: "Invalid bridge response" });
  assert.deepEqual(asLegacyResult({ ok: false, reason: "invalid-response", error: "Traceback" }, "x"), { ok: false, data: null, error: "Traceback" });
  assert.deepEqual(asLegacyResult({ ok: false, reason: "rejected", error: null }), { ok: false, data: null, error: null });
});

test("a given mode rides along on any vehicle action, as the routes always sent it", () => {
  assert.deepEqual(vehicleActionArgs("c", { action: "arm", mode: "GUIDED" }, "8"), ["action", "--connection", "c", "--action", "arm", "--mode", "GUIDED", "--timeout", "8"]);
  assert.deepEqual(vehicleActionArgs("c", { action: "disarm" }, "8"), ["action", "--connection", "c", "--action", "disarm", "--timeout", "8"]);
  assert.deepEqual(vehicleActionArgs("c", { action: "takeoff", altitude: 15 }, "10"), ["action", "--connection", "c", "--action", "takeoff", "--altitude", "15", "--timeout", "10"]);
});

/** Runs one bridge-adapter call with safeSpawn's spawner replaced; returns the argv it got and the result. */
async function withFakeSpawn<T>(stdout: string, stderr: string, call: () => Promise<T>): Promise<{ argv: string[]; result: T }> {
  let argv: string[] = [];
  __setSpawnerForTests(((_cmd: string, args: string[]) => {
    argv = [...args];
    const child: any = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new Writable({ write: (_c, _e, cb) => cb() });
    child.exitCode = null;
    child.signalCode = null;
    child.kill = () => true;
    setImmediate(() => {
      child.stdout.end(stdout);
      child.stderr.end(stderr);
      setImmediate(() => {
        child.exitCode = 0;
        child.emit("exit", 0, null);
        child.emit("close", 0, null);
      });
    });
    return child;
  }) as any);
  try {
    const result = await call();
    return { argv, result };
  } finally {
    __setSpawnerForTests(null);
  }
}

test("bridge adapter: setup calls run the scripts and arguments the routes ran", async () => {
  const a = new BridgeVehicleAdapter({ pythonExec: "python3", scriptsDir: "/s" });
  const C = "tcp:127.0.0.1:5760";
  const ok = JSON.stringify({ success: true, ack: 0 });
  let r: { argv: string[]; result: unknown } = await withFakeSpawn(ok, "", () => a.startCalibration(C, "accel", { timeoutS: 10 }));
  assert.deepEqual(r.argv, ["/s/mavlink_calibration.py", "start", "--connection", C, "--mode", "accel", "--timeout", "10"]);
  r = await withFakeSpawn(ok, "", () => a.cancelCalibration(C, { timeoutS: 8 }));
  assert.deepEqual(r.argv, ["/s/mavlink_calibration.py", "cancel", "--connection", C, "--timeout", "8"]);
  r = await withFakeSpawn(ok, "", () => a.inspect(C, { timeoutS: 6 }));
  assert.deepEqual(r.argv, ["/s/mavlink_inspector.py", "--connection", C, "--timeout", "6"]);
  r = await withFakeSpawn(ok, "", () => a.inspect(C, { timeoutS: 6, liveDurationS: 2 }));
  assert.deepEqual(r.argv, ["/s/mavlink_inspector.py", "--connection", C, "--timeout", "6", "--live", "--duration", "2"]);
  r = await withFakeSpawn(ok, "", () => a.uploadScript(C, "/tmp/x/m.lua", "m.lua", { timeoutS: 8 }));
  assert.deepEqual(r.argv, ["/s/mavlink_airframe.py", "upload-script", "--connection", C, "--file", "/tmp/x/m.lua", "--name", "m.lua", "--timeout", "8"]);
  r = await withFakeSpawn(JSON.stringify({ success: true, count: 0, params: [] }), "", () => a.listParams(C, { timeoutS: 14 }));
  assert.deepEqual(r.argv, ["/s/mavlink_params.py", "list", "--connection", C, "--timeout", "14"]);

  // The airframe bridge's result is its last JSON line (MAVFTP may print first); stderr is trimmed.
  const detect = await withFakeSpawn(`progress...\n{"success": true, "params": {"FRAME_CLASS": 1}, "missing": []}\n`, "", () => a.detectAirframe(C, { timeoutS: 8 }));
  assert.deepEqual(detect.argv, ["/s/mavlink_airframe.py", "detect", "--connection", C, "--timeout", "8"]);
  assert.ok(detect.result.ok && detect.result.data.params.FRAME_CLASS === 1);
  const crashed = await withFakeSpawn("", "  Traceback: no heartbeat  \n", () => a.detectAirframe(C));
  assert.deepEqual(asLegacyResult(crashed.result, "Invalid airframe bridge response"), { ok: false, data: {}, error: "Traceback: no heartbeat" });
  const garbage = await withFakeSpawn("{not json", "", () => a.detectAirframe(C));
  assert.deepEqual(asLegacyResult(garbage.result, "Invalid airframe bridge response"), { ok: false, data: null, error: "Invalid airframe bridge response" });

  const fw = await withFakeSpawn(
    JSON.stringify({
      success: true,
      snapshot: { heartbeat: { type: 2, autopilot: 3, baseMode: 81 } },
      autopilotVersion: { version: "4.7.3", versionType: "official", capabilities: 8192, request: "request_autopilot_capabilities" },
      autopilotVersionStatus: "ok",
    }),
    "",
    () => a.getFirmwareInfo(C, { timeoutS: 6 }),
  );
  assert.deepEqual(fw.argv, ["/s/mavlink_inspector.py", "--connection", C, "--timeout", "6", "--firmware"]);
  assert.ok(fw.result.ok);
  if (fw.result.ok) {
    assert.equal(fw.result.data.version, "4.7.3");
    assert.equal(fw.result.data.versionRequest, "request_autopilot_capabilities");
    assert.deepEqual(fw.result.data.protocolFlags, ["MAVLINK2"]);
  }
  const silent = await withFakeSpawn(
    JSON.stringify({ success: true, snapshot: { heartbeat: { type: 2, autopilot: 12, baseMode: 0 } }, autopilotVersion: null, autopilotVersionStatus: "not-answered" }),
    "",
    () => a.getFirmwareInfo(C),
  );
  assert.ok(silent.result.ok);
  if (silent.result.ok) {
    assert.equal(silent.result.data.version, null);
    assert.equal(silent.result.data.versionStatus, "not-answered");
    assert.equal(silent.result.data.autopilot, "px4", "the heartbeat's part is kept when the version is not answered");
  }
});
