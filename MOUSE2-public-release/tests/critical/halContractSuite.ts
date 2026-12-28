/**
 * Vehicle adapter contract (HAL). Every VehicleAdapter must pass this suite;
 * halContract.test.ts runs it against the fake adapter and the real bridge
 * adapter. Not a test file itself (no .test.ts), so the runner loads it only
 * through halContract.test.ts.
 *
 * The offline part needs no vehicle. The vehicle part needs a connection to a
 * vehicle the suite may change (mission, fence, rally, FENCE_MARGIN or PX4's
 * NAV_ACC_RAD): the fake, or ArduPilot or PX4 SITL via MOUSE_SITL_CONNECTION.
 * Never point it at real hardware.
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { allCapabilities, capabilitiesFor, type AutopilotId } from "../../server/hal/capabilities";
import type { HalResult, MissionWaypoint, VehicleAdapter } from "../../server/hal/types";

export interface ContractTarget {
  name: string;
  make: () => VehicleAdapter;
  /** A connection to a vehicle the suite may change, or null to skip the vehicle part. */
  vehicle: string | null;
  /** A well-formed connection with no vehicle behind it. */
  unreachable: string;
  /** Per-call timeout for vehicle calls (s). */
  timeoutS: number;
  /**
   * The vehicle may also be calibrated and given a script file. Only the
   * fake: on a shared SITL instance these disturb other users.
   */
  setupWrites?: boolean;
}

/**
 * A parameter the suite may change and restore, per autopilot: one that only
 * matters in flight (fence margin; PX4's waypoint acceptance radius).
 */
const TEST_PARAM: Record<AutopilotId, string> = { ardupilot: "FENCE_MARGIN", px4: "NAV_ACC_RAD", generic: "FENCE_MARGIN" };

const VERSION_STATUSES = ["ok", "no-autopilot-heartbeat", "not-answered", "no-version", "not-requested"];

// Near ArduPilot SITL's default home (CMAC), so SITL accepts the geometry.
const HOME = { lat: -35.363261, lng: 149.16523 };
const at = (dn: number, de: number) => ({
  lat: HOME.lat + dn / 111320,
  lng: HOME.lng + de / (111320 * Math.cos((HOME.lat * Math.PI) / 180)),
});
const wp = (dn: number, de: number, o: Record<string, unknown> = {}): MissionWaypoint => ({ ...at(dn, de), altitude: 30, action: "flythrough", ...o });

function ok<T>(r: HalResult<T>, label: string): T {
  if (!r.ok) assert.fail(`${label}: expected ok, got ${r.reason}: ${r.error}`);
  return r.data;
}

function refused(r: HalResult<unknown>, label: string): string {
  assert.equal(r.ok, false, `${label}: expected a refusal`);
  if (r.ok) throw new Error("unreachable");
  assert.ok(r.error && r.error.length > 0, `${label}: a refusal must carry an error message`);
  return r.error;
}

const ROUND_TRIP: MissionWaypoint[] = [
  wp(20, 0),
  wp(40, 0, { altitude: 40 }),
  wp(40, 30, { altitude: 35, action: "hover", actionParams: { hoverTime: 5 } }),
  { action: "do_jump", actionParams: { targetSeq: 2, repeatCount: 1 } },
  wp(0, 30),
];

export function adapterContract(t: ContractTarget): void {
  describe(`vehicle adapter contract: ${t.name}`, () => {
    // ---- offline ------------------------------------------------------------
    test("validate accepts a valid mission and counts its waypoints", async () => {
      const v = ok(await t.make().validateMission([wp(20, 0), wp(40, 0)], "ardupilot"), "validate");
      assert.equal(v.valid, true);
      if (v.valid) assert.equal(v.count, 2);
    });

    test("validate applies the upload's own rules and says why it refuses", async () => {
      const a = t.make();
      for (const [label, mission] of [
        ["300 m, above the mission ceiling", [wp(20, 0, { altitude: 300 })]],
        ["loiter radius 0 m", [wp(20, 0, { action: "loiter_turns", actionParams: { turns: 1, radius: 0 } })]],
        ["a jump to itself", [wp(20, 0), { action: "do_jump", actionParams: { targetSeq: 2, repeatCount: 1 } }]],
        ["unknown action", [wp(20, 0, { action: "teleport" })]],
      ] as const) {
        const v = ok(await a.validateMission(mission as unknown as MissionWaypoint[], "ardupilot"), label);
        assert.equal(v.valid, false, label);
        if (!v.valid) assert.ok(v.error.length > 0, label);
      }
    });

    test("validate refuses CONDITION_CHANGE_ALT exactly where the capability table says", async () => {
      const a = t.make();
      const mission = [wp(20, 0), { action: "condition_change_alt", actionParams: { rateMps: 1, targetAltM: 40, frame: "relative" } }, wp(40, 0)];
      for (const caps of allCapabilities()) {
        const v = ok(await a.validateMission(mission, caps.id), caps.id);
        assert.equal(v.valid, !caps.refusesConditionChangeAlt, `${caps.id}: ${JSON.stringify(v)}`);
      }
    });

    test("an invalid connection string is refused before any vehicle call", async () => {
      const a = t.make();
      const bad = "tcp:127.0.0.1:5760;rm -rf /";
      const calls: Array<[string, Promise<HalResult<unknown>>]> = [
        ["uploadMission", a.uploadMission(bad, [wp(20, 0)])],
        ["downloadMission", a.downloadMission(bad)],
        ["uploadFence", a.uploadFence(bad, { points: [at(0, 0), at(10, 0), at(0, 10)], action: "warn", minAltitude: 0, maxAltitude: 100, enable: true })],
        ["downloadRally", a.downloadRally(bad)],
        ["identify", a.identify(bad)],
        ["getParam", a.getParam(bad, "FENCE_MARGIN")],
        ["sendCommand", a.sendCommand(bad, { action: "require_disarmed" })],
        ["listParams", a.listParams(bad)],
        ["setParam", a.setParam(bad, "FENCE_MARGIN", 3)],
        ["getFirmwareInfo", a.getFirmwareInfo(bad)],
        ["startCalibration", a.startCalibration(bad, "level")],
        ["cancelCalibration", a.cancelCalibration(bad)],
        ["detectAirframe", a.detectAirframe(bad)],
        ["uploadScript", a.uploadScript(bad, "/nonexistent/m.lua", "m.lua")],
        ["inspect", a.inspect(bad)],
        ["inspect live", a.inspect(bad, { liveDurationS: 1 })],
      ];
      for (const [label, p] of calls) {
        assert.match(refused(await p, label), /Invalid connection/, label);
      }
    });

    test("a vehicle that does not answer gives a refusal with a message, never data", async () => {
      const a = t.make();
      const o = { timeoutS: 1 };
      for (const [label, r] of [
        ["downloadMission", await a.downloadMission(t.unreachable, o)],
        ["identify", await a.identify(t.unreachable, o)],
        ["getArmedState", await a.getArmedState(t.unreachable, o)],
        ["getFirmwareInfo", await a.getFirmwareInfo(t.unreachable, o)],
        ["inspect", await a.inspect(t.unreachable, o)],
        ["detectAirframe", await a.detectAirframe(t.unreachable, o)],
        ["startCalibration", await a.startCalibration(t.unreachable, "level", o)],
      ] as const) {
        // Reached the link (not refused as a connection string) and still no data.
        assert.doesNotMatch(refused(r, label), /Invalid connection/, label);
      }
    });

    // ---- vehicle ------------------------------------------------------------
    const conn = t.vehicle;
    const vt = (name: string, fn: (a: VehicleAdapter, c: string) => Promise<void>) =>
      test(name, { skip: conn ? false : "no vehicle connection (set MOUSE_SITL_CONNECTION for the bridge adapter)" }, () => fn(t.make(), conn!));
    const o = { timeoutS: t.timeoutS };

    const capsOf = async (a: VehicleAdapter, c: string) => {
      const id = ok(await a.identify(c, o), "identify");
      assert.ok(id.autopilot, "a vehicle's heartbeat names its autopilot");
      return capabilitiesFor(id.autopilot as AutopilotId);
    };

    vt("identify reads the autopilot, its capabilities and the armed state from the heartbeat", async (a, c) => {
      const id = ok(await a.identify(c, o), "identify");
      assert.ok(id.autopilot);
      assert.deepEqual(id.capabilities, capabilitiesFor(id.autopilot!));
      assert.equal(typeof id.armed, "boolean");
      const armed = ok(await a.getArmedState(c, o), "armed");
      assert.equal(armed.armed, id.armed);
      const fw = ok(await a.getFirmwareInfo(c, o), "firmware");
      assert.equal(fw.autopilot, id.autopilot);
      assert.equal(fw.autopilotLabel, capabilitiesFor(id.autopilot!).label);
    });

    vt("require_disarmed succeeds on a disarmed vehicle", async (a, c) => {
      const r = ok(await a.sendCommand(c, { action: "require_disarmed" }, { timeoutS: 4 }), "require_disarmed");
      assert.equal(r.ackName, "DISARMED");
    });

    vt("a mission reads back as uploaded: order, positions, parameters, DO_JUMP target, home", async (a, c) => {
      const caps = await capsOf(a, c);
      ok(await a.uploadMission(c, ROUND_TRIP, o), "upload");
      const down = ok(await a.downloadMission(c, o), "download");
      assert.equal(down.count, ROUND_TRIP.length);
      assert.equal(down.waypoints.length, ROUND_TRIP.length, "the home placeholder is not an operator waypoint");
      assert.equal(down.home !== null, caps.missionSeq0IsHome, `home returned iff seq 0 is home (${caps.id})`);
      ROUND_TRIP.forEach((sent, i) => {
        const got = down.waypoints[i] as Record<string, any>;
        assert.equal(got.action, String(sent.action), `waypoint ${i + 1} action`);
        if (sent.action !== "do_jump") {
          assert.ok(Math.abs(Number(got.lat) - Number(sent.lat)) < 1e-6, `waypoint ${i + 1} lat`);
          assert.ok(Math.abs(Number(got.lng) - Number(sent.lng)) < 1e-6, `waypoint ${i + 1} lng`);
          assert.ok(Math.abs(Number(got.altitude) - Number(sent.altitude)) < 0.01, `waypoint ${i + 1} altitude`);
        }
      });
      const jump = down.waypoints[3] as Record<string, any>;
      assert.equal(Number(jump.actionParams.targetSeq), 2, "DO_JUMP reads back as the planner's waypoint number");
      assert.equal(Number(jump.actionParams.repeatCount), 1);
      assert.equal(Number((down.waypoints[2] as any).actionParams.hoverTime), 5);
    });

    vt("a refused mission leaves the vehicle's mission as it was", async (a, c) => {
      const caps = await capsOf(a, c);
      ok(await a.uploadMission(c, ROUND_TRIP, o), "upload");
      refused(await a.uploadMission(c, [wp(20, 0, { altitude: 300 })], o), "300 m mission");
      const changeAlt = await a.uploadMission(c, [wp(20, 0), { action: "condition_change_alt", actionParams: { rateMps: 1, targetAltM: 40 } }], o);
      if (caps.refusesConditionChangeAlt) {
        assert.match(refused(changeAlt, "condition_change_alt"), /change altitude/);
      } else {
        ok(changeAlt, "condition_change_alt");
        ok(await a.uploadMission(c, ROUND_TRIP, o), "re-upload");
      }
      const down = ok(await a.downloadMission(c, o), "download");
      assert.equal(down.count, ROUND_TRIP.length);
    });

    vt("a geofence reads back as uploaded (refused where the table says the bridge cannot)", async (a, c) => {
      const caps = await capsOf(a, c);
      const points = [at(-100, -100), at(100, -100), at(100, 100), at(-100, 100)];
      if (!caps.legacyFenceRally) {
        const fence = { points, action: "warn" as const, minAltitude: 0, maxAltitude: 100, enable: false };
        assert.match(refused(await a.uploadFence(c, fence, o), "fence upload"), /not supported on/);
        assert.match(refused(await a.downloadFence(c, o), "fence download"), /not supported on/);
        return;
      }
      const up = ok(await a.uploadFence(c, { points, action: "warn", minAltitude: 0, maxAltitude: 100, enable: false }, o), "fence upload");
      assert.equal(up.uploadedPoints, points.length);
      const down = ok(await a.downloadFence(c, o), "fence download");
      assert.equal(down.points.length, points.length);
      points.forEach((p, i) => {
        assert.ok(Math.abs(down.points[i].lat - p.lat) < 1e-5 && Math.abs(down.points[i].lng - p.lng) < 1e-5, `fence point ${i + 1}`);
      });
    });

    vt("rally points read back as uploaded (refused where the table says the bridge cannot)", async (a, c) => {
      const caps = await capsOf(a, c);
      const points = [{ ...at(50, 50), altitude: 30 }, { ...at(-50, 50), altitude: 40 }];
      if (!caps.legacyFenceRally) {
        assert.match(refused(await a.uploadRally(c, points, o), "rally upload"), /not supported on/);
        assert.match(refused(await a.downloadRally(c, o), "rally download"), /not supported on/);
        return;
      }
      const up = ok(await a.uploadRally(c, points, o), "rally upload");
      assert.equal(up.uploadedRallyPoints, points.length);
      const down = ok(await a.downloadRally(c, o), "rally download");
      assert.equal(down.count, points.length);
      points.forEach((p, i) => {
        const got = down.points[i];
        assert.ok(Math.abs(got.lat - p.lat) < 1e-6 && Math.abs(got.lng - p.lng) < 1e-6, `rally point ${i + 1}`);
        assert.equal(Number(got.altitude), p.altitude, `rally point ${i + 1} altitude`);
      });
    });

    vt("a parameter written reads back, and an unknown one is refused", async (a, c) => {
      const name = TEST_PARAM[(await capsOf(a, c)).id];
      const before = ok(await a.getParam(c, name, o), "get");
      try {
        const target = Number(before.value) === 3 ? 4 : 3;
        const set = ok(await a.setParam(c, name, target, o), "set");
        assert.equal(Number(set.value), target);
        assert.equal(Number(ok(await a.getParam(c, name, o), "get after set").value), target);
      } finally {
        await a.setParam(c, name, Number(before.value), o);
      }
      refused(await a.getParam(c, "NO_SUCH_PARAM_X", { timeoutS: 3 }), "unknown parameter");
    });

    vt("the parameter list is [{name, value}] and holds a known parameter", async (a, c) => {
      const list = ok(await a.listParams(c, { timeoutS: Math.max(t.timeoutS, 20) }), "list") as Record<string, any>;
      assert.ok(Array.isArray(list.params), "params is an array, as mavlink_params.py list prints it");
      const name = TEST_PARAM[(await capsOf(a, c)).id];
      const fm = list.params.find((p: any) => p.name === name);
      assert.ok(fm && Number.isFinite(Number(fm.value)), `${name} listed with a numeric value`);
      assert.equal(Number(list.count), list.params.length);
    });

    vt("firmware info: the heartbeat's autopilot, and a version only when the vehicle reported one", async (a, c) => {
      const id = ok(await a.identify(c, o), "identify");
      const fw = ok(await a.getFirmwareInfo(c, o), "firmware");
      assert.equal(fw.autopilot, id.autopilot);
      assert.ok(VERSION_STATUSES.includes(fw.versionStatus), fw.versionStatus);
      if (fw.version !== null) {
        assert.match(fw.version, /^\d+\.\d+\.\d+$/);
        assert.equal(fw.versionStatus, "ok");
        assert.ok(fw.versionRequest === "request_message" || fw.versionRequest === "request_autopilot_capabilities");
      } else {
        assert.notEqual(fw.versionStatus, "ok", "a missing version says why");
        assert.equal(fw.versionType, null);
      }
      if (fw.protocolCapabilities === null) assert.equal(fw.protocolFlags, null, "no bitmask, no flags: never assumed");
      else assert.ok(Array.isArray(fw.protocolFlags));
    });

    vt("the inspector gives a heartbeat snapshot and live message counts", async (a, c) => {
      const snap = ok(await a.inspect(c, o), "snapshot") as Record<string, any>;
      assert.equal(typeof snap.snapshot?.heartbeat?.autopilot, "number");
      const live = ok(await a.inspect(c, { ...o, liveDurationS: 1 }), "live") as Record<string, any>;
      assert.equal(typeof live.live?.messageCounts, "object");
    });

    vt("airframe detection reads FRAME_CLASS on ArduPilot and refuses with a message elsewhere", async (a, c) => {
      const caps = await capsOf(a, c);
      const r = await a.detectAirframe(c, o);
      if (caps.id === "ardupilot") {
        const d = ok(r, "detect");
        assert.ok(Number.isFinite(Number(d.params.FRAME_CLASS)));
        assert.ok(Array.isArray(d.missing));
      } else {
        assert.match(refused(r, "detect"), /FRAME_CLASS/);
      }
    });

    const wt = (name: string, fn: (a: VehicleAdapter, c: string) => Promise<void>) =>
      test(name, { skip: conn && t.setupWrites ? false : "needs a vehicle the suite may calibrate and give files (the fake only)" }, () => fn(t.make(), conn!));

    wt("calibration start and cancel are acknowledged", async (a, c) => {
      for (const mode of ["level", "gyro", "baro"] as const) {
        const r = ok(await a.startCalibration(c, mode, o), mode);
        assert.ok(r.ack === null || r.ack === undefined || Number.isInteger(r.ack), `${mode} ack`);
      }
      ok(await a.cancelCalibration(c, o), "cancel");
    });

    wt("a script is uploaded and verified; a bad name is refused", async (a, c) => {
      const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
      const { tmpdir } = await import("node:os");
      const path = await import("node:path");
      const dir = mkdtempSync(path.join(tmpdir(), "hal-script-"));
      try {
        const file = path.join(dir, "contract.lua");
        writeFileSync(file, "-- contract test\nreturn\n");
        const up = ok(await a.uploadScript(c, file, "contract.lua", o), "upload");
        assert.match(up.remotePath, /contract\.lua$/);
        assert.equal(up.bytes, 24);
        refused(await a.uploadScript(c, file, "../evil.lua", o), "path in the name");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
}
