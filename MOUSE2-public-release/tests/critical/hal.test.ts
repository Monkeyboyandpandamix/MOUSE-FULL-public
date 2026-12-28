/** Unit tests for the HAL pieces that need no bridge: capability detection, result mapping, profiles. */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  autopilotFromHeartbeat,
  capabilitiesFor,
  jumpTargetToSeq,
  seqToJumpTarget,
  missionItemCount,
  parseAutopilotId,
} from "../../server/hal/capabilities";
import { toResult, identityFromHeartbeat, vehicleActionArgs, BridgeVehicleAdapter } from "../../server/hal/bridgeAdapter";
import {
  readHardwareProfile,
  stampHardwareProfile,
  profileFromIdentity,
  autopilotOfDrone,
  HardwareProfileConflictError,
} from "../../server/hal/profile";

test("the autopilot comes from the heartbeat, and never from a non-flight-controller one", () => {
  assert.equal(autopilotFromHeartbeat(3), "ardupilot");
  assert.equal(autopilotFromHeartbeat(12), "px4");
  assert.equal(autopilotFromHeartbeat(0), "generic");
  assert.equal(autopilotFromHeartbeat(8), null, "MAV_AUTOPILOT_INVALID: a GCS, camera or gimbal");
  for (const v of [undefined, null, "", "x", -1, 3.5]) assert.equal(autopilotFromHeartbeat(v), null, String(v));
});

test("ArduPilot-only mission rules live in the capability table", () => {
  const ap = capabilitiesFor("ardupilot");
  const px4 = capabilitiesFor("px4");
  assert.equal(ap.refusesConditionChangeAlt, true);
  assert.equal(px4.refusesConditionChangeAlt, true, "PX4 v1.18 SITL answers UNSUPPORTED");
  assert.equal(capabilitiesFor("generic").refusesConditionChangeAlt, false);
  assert.equal(ap.legacyFenceRally, true);
  assert.equal(px4.legacyFenceRally, false, "PX4 keeps fences and rally points as missions");
  assert.equal(missionItemCount(ap, 5), 6, "seq 0 home placeholder");
  assert.equal(missionItemCount(px4, 5), 5);
  assert.equal(jumpTargetToSeq(ap, 3), 3);
  assert.equal(jumpTargetToSeq(px4, 3), 2);
  for (const c of [ap, px4]) assert.equal(seqToJumpTarget(c, jumpTargetToSeq(c, 7)), 7);
  assert.equal(parseAutopilotId("PX4"), "px4");
  assert.equal(parseAutopilotId("betaflight"), null);
});

test("bridge output maps to results the way the routes read it", () => {
  assert.deepEqual(toResult({ parsed: { success: true, n: 1 }, stderr: "" }), { ok: true, data: { success: true, n: 1 } });
  const rejected = toResult({ parsed: { success: false, error: "Vehicle rejected mission" }, stderr: "trace" });
  assert.equal(rejected.ok, false);
  if (!rejected.ok) assert.equal(rejected.error, "Vehicle rejected mission");
  const empty = toResult({ parsed: {}, stderr: "boom" });
  if (!empty.ok) assert.deepEqual([empty.reason, empty.error], ["rejected", "boom"]);
  const garbage = toResult({ parsed: undefined, stderr: "" });
  if (!garbage.ok) assert.deepEqual([garbage.reason, garbage.error], ["invalid-response", null]);
});

test("armed state is read only from a flight controller's base_mode", () => {
  assert.equal(identityFromHeartbeat({ autopilot: 3, type: 2, baseMode: 128 + 81 }).armed, true);
  assert.equal(identityFromHeartbeat({ autopilot: 3, type: 2, baseMode: 81 }).armed, false);
  const gcs = identityFromHeartbeat({ autopilot: 8, type: 6, baseMode: 192 });
  assert.equal(gcs.armed, null);
  assert.equal(gcs.capabilities, null);
});

test("vehicle actions become the bridge's argv", () => {
  assert.deepEqual(vehicleActionArgs("tcp:127.0.0.1:5760", { action: "set_mode", mode: "LOITER" }, "8"),
    ["action", "--connection", "tcp:127.0.0.1:5760", "--action", "set_mode", "--mode", "LOITER", "--timeout", "8"]);
  assert.deepEqual(vehicleActionArgs("c", { action: "gimbal", pitch: -45, yaw: 10 }, "10"),
    ["action", "--connection", "c", "--action", "gimbal", "--pitch", "-45", "--yaw", "10", "--timeout", "10"]);
});

test("hardware profiles: revision stamping, conflicts, unknown formats", () => {
  const now = new Date("2026-12-06T00:00:00Z");
  const first = stampHardwareProfile({ schemaVersion: 1, autopilot: "px4", source: "manual" }, undefined, now)!;
  assert.equal(first.revision, 1);
  assert.equal(first.updatedAt, now.toISOString());
  const second = stampHardwareProfile({ schemaVersion: 1, autopilot: "ardupilot", source: "manual", revision: 1 }, first, now)!;
  assert.equal(second.revision, 2);
  assert.throws(() => stampHardwareProfile({ schemaVersion: 1, autopilot: "px4", source: "manual", revision: 1 }, second), HardwareProfileConflictError);
  assert.equal(stampHardwareProfile(null, second), null);

  assert.equal(readHardwareProfile({ schemaVersion: 2, autopilot: "px4" }), null, "newer format: not guessed at");
  assert.equal(readHardwareProfile({ schemaVersion: 1, autopilot: "betaflight" }), null);
  assert.equal(autopilotOfDrone({ hardwareProfile: second }), "ardupilot");
  assert.equal(autopilotOfDrone({}), null);

  const detected = profileFromIdentity(identityFromHeartbeat({ autopilot: 12, type: 2, baseMode: 0 }), now)!;
  assert.deepEqual([detected.autopilot, detected.source, detected.mavType], ["px4", "heartbeat", 2]);
  assert.equal(profileFromIdentity(identityFromHeartbeat({ autopilot: 8, type: 6 })), null);
});

test("identify reads the heartbeat from the inspector's snapshot", async () => {
  // Output of mavlink_inspector.py against ArduCopter 4.7.3 SITL.
  const printed = { success: true, snapshot: { heartbeat: { type: 2, autopilot: 3, baseMode: 81, customMode: 0, systemStatus: 3 }, attitude: null } };
  const a = new BridgeVehicleAdapter({ pythonExec: "unused", scriptsDir: "unused" });
  a.run = async () => ({ parsed: printed, stderr: "" });
  const id = await a.identify("tcp:127.0.0.1:5760");
  assert.ok(id.ok, JSON.stringify(id));
  if (id.ok) assert.deepEqual([id.data.autopilot, id.data.armed, id.data.mavType], ["ardupilot", false, 2]);
  a.run = async () => ({ parsed: { success: true, snapshot: {} }, stderr: "" });
  const none = await a.identify("tcp:127.0.0.1:5760");
  assert.equal(none.ok, false);
  if (!none.ok) assert.match(String(none.error), /no heartbeat/);
});
