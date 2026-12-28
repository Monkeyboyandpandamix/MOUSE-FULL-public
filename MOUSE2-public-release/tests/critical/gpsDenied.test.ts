/**
 * GPS-denied navigation: capability detection, EKF3 source-set planning
 * (shared/gpsDenied.ts) and the /api/gps-denied routes with a fake bridge.
 */
import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import type { AddressInfo } from "node:net";
import {
  assessCapability,
  planSourceConfiguration,
  gpsFixUsable,
  fcNavigationSource,
  isNonGpsSet,
  type NavProbe,
} from "../../shared/gpsDenied";
import { registerGpsDeniedRoutes, __setGpsDeniedBridgeForTests } from "../../server/routes/gpsDenied";
import { apiPermissionForRequest } from "../../server/routes/middleware";

const BASE_PARAMS: Record<string, number> = {
  AHRS_EKF_TYPE: 3, EK3_ENABLE: 1, GPS1_TYPE: 1, FS_EKF_ACTION: 1, FS_EKF_THRESH: 0.8, SCR_ENABLE: 0,
  EK3_SRC1_POSXY: 3, EK3_SRC1_VELXY: 3, EK3_SRC1_POSZ: 1, EK3_SRC1_VELZ: 3, EK3_SRC1_YAW: 1,
  EK3_SRC2_POSXY: 0, EK3_SRC2_VELXY: 0, EK3_SRC2_POSZ: 1, EK3_SRC2_VELZ: 0, EK3_SRC2_YAW: 0,
  EK3_SRC3_POSXY: 0, EK3_SRC3_VELXY: 0, EK3_SRC3_POSZ: 1, EK3_SRC3_VELZ: 0, EK3_SRC3_YAW: 0,
  EK3_SRC_OPTIONS: 0, FLOW_TYPE: 0, VISO_TYPE: 0, RNGFND1_TYPE: 0, EK3_FLOW_USE: 1,
};
const gps = { fixType: 3, satellites: 12, ephM: 0.8, velAccM: 0.2, ageMs: 100 };

function probe(params: Record<string, number> = {}, messages: NavProbe["messages"] = {}, autopilot: NavProbe["autopilot"] = "ardupilot"): NavProbe {
  return { autopilot, params: { ...BASE_PARAMS, ...params }, listenedS: 6, messages: { gpsRaw: gps, ...messages } };
}
const FLOW = { FLOW_TYPE: 10, RNGFND1_TYPE: 100, RNGFND1_ORIENT: 25, RNGFND1_MAX: 40 };
const FLOW_MSGS = { opticalFlow: { quality: 51, count: 30, ageMs: 50 }, distanceSensors: [{ orientation: 25, currentM: 0.1, minM: 0.2, maxM: 40, ageMs: 50 }] };
const valueOf = (plan: ReturnType<typeof planSourceConfiguration>, name: string) => plan.params.find((p) => p.name === name)?.value;

test("GPS health comes from fix type and satellites, not from a position being present", () => {
  assert.equal(gpsFixUsable({ gpsFixType: 1, gpsSatellites: 10 }), false, "no 3D fix");
  assert.equal(gpsFixUsable({ gpsFixType: 3, gpsSatellites: 4 }), false, "too few satellites");
  assert.equal(gpsFixUsable({ gpsFixType: 3, gpsSatellites: 9 }), true);
  assert.equal(gpsFixUsable({}), null, "unknown when the row has neither");
  assert.equal(fcNavigationSource({ gpsFixType: 0, ekfFlags: 8 | 16 }), "non_gps");
  assert.equal(fcNavigationSource({ gpsFixType: 0, ekfFlags: 1 | 2 }), "none");
  assert.equal(fcNavigationSource({ gpsFixType: 3, gpsSatellites: 10, ekfFlags: 1 | 2 | 8 | 16 }), "gps");
  assert.equal(fcNavigationSource({ gpsFixType: 3, gpsSatellites: 10, ekfFlags: 1024 | 16 }), "none", "uninitialised EKF");
});

test("optical flow + rangefinder: set 1 GPS, sets 2 and 3 optical flow, failsafe kept", () => {
  const p = probe(FLOW, FLOW_MSGS);
  const cap = assessCapability(p);
  assert.equal(cap.combination, "optflow");
  assert.equal(cap.opticalFlow.usable, true);
  const plan = planSourceConfiguration(cap, p.params);
  assert.equal(plan.ok, true);
  assert.deepEqual(
    [1, 2, 3].map((n) => ["POSXY", "VELXY", "POSZ", "VELZ", "YAW"].map((f) => valueOf(plan, `EK3_SRC${n}_${f}`))),
    [[3, 3, 1, 3, 1], [0, 5, 1, 0, 1], [0, 5, 1, 0, 1]],
  );
  assert.equal(valueOf(plan, "EK3_SRC_OPTIONS"), 0);
  assert.equal(valueOf(plan, "FS_EKF_ACTION"), 1);
  assert.equal(valueOf(plan, "SCR_ENABLE"), 1);
  assert.deepEqual(plan.scriptParams.map((s) => [s.name, s.value]), [["GDN_ENABLE", 1], ["GDN_SET", 2]]);
  assert.ok(plan.requiresReboot, "SCR_ENABLE changes need a reboot");
  assert.ok(!plan.changes.some((c) => c.name === "EK3_SRC1_POSXY"), "unchanged values are not rewritten");
});

test("optical flow without a downward rangefinder is not usable, and nothing else -> refused", () => {
  const p = probe({ FLOW_TYPE: 5 }, { opticalFlow: { quality: 100, count: 10, ageMs: 10 } });
  const cap = assessCapability(p);
  assert.equal(cap.opticalFlow.usable, false);
  assert.match(cap.opticalFlow.issues.join(" "), /rangefinder/);
  const plan = planSourceConfiguration(cap, p.params);
  assert.equal(plan.ok, false);
  assert.equal(plan.changes.length, 0, "nothing is written when refused");
  assert.match(plan.refusedReason!, /No usable non-GPS/);
  const fs = planSourceConfiguration(cap, { ...p.params, FS_EKF_ACTION: 0 }, { failsafeOnly: true });
  assert.equal(fs.ok, true);
  assert.deepEqual(fs.changes.map((c) => [c.name, c.value]), [["FS_EKF_ACTION", 1]]);
});

test("ExtNav (VIO) only: set 2 ExtNav; yaw from ExtNav only with a yaw-aligning backend", () => {
  const p = probe({ VISO_TYPE: 2 }, { extNav: { kind: "ODOMETRY", count: 100, ageMs: 20 } });
  const plan = planSourceConfiguration(assessCapability(p), p.params);
  assert.equal(plan.combination, "extnav");
  assert.deepEqual(["POSXY", "VELXY", "POSZ", "VELZ", "YAW"].map((f) => valueOf(plan, `EK3_SRC2_${f}`)), [6, 6, 1, 6, 6]);
  const p1 = probe({ VISO_TYPE: 1 }, {});
  const plan1 = planSourceConfiguration(assessCapability(p1), p1.params);
  assert.equal(valueOf(plan1, "EK3_SRC2_YAW"), 1, "MAVLink backend does not align yaw: compass");
  assert.ok(plan1.warnings.some((w) => /no VIO traffic/.test(w)), "unverified ExtNav is flagged");
});

test("VIO traffic seen but VISO_TYPE=0: plan enables VISO_TYPE (reboot)", () => {
  const p = probe({}, { vioHeartbeat: true, extNav: { kind: "VISION_POSITION_ESTIMATE", count: 50, ageMs: 30 } });
  const plan = planSourceConfiguration(assessCapability(p), p.params);
  assert.equal(valueOf(plan, "VISO_TYPE"), 1);
  assert.ok(plan.requiresReboot);
});

test("adding ExtNav to a source set needs a reboot (EKF3 allocates ExtNav buffers at boot)", () => {
  // VISO_TYPE and SCR_ENABLE already set, so only EK3_SRC2_* change. Without the
  // reboot the EKF fused nothing after switching and the EKF failsafe landed (SITL).
  const p = probe({ VISO_TYPE: 2, SCR_ENABLE: 1 }, { extNav: { kind: "ODOMETRY", count: 100, ageMs: 20 } });
  const plan = planSourceConfiguration(assessCapability(p), p.params);
  assert.ok(plan.changes.every((c) => c.name.startsWith("EK3_SRC")), JSON.stringify(plan.changes));
  assert.ok(plan.requiresReboot, "ExtNav newly used in a source set");
  // Already configured: nothing changes, no reboot.
  const applied = { ...p.params, ...Object.fromEntries(plan.changes.map((c) => [c.name, c.value])) };
  const again = planSourceConfiguration(assessCapability({ ...p, params: applied }), applied);
  assert.equal(again.changes.length, 0);
  assert.equal(again.requiresReboot, false);
});

test("both fitted: set 2 ExtNav, set 3 optical flow, ExtNav kept aligned", () => {
  const p = probe({ ...FLOW, VISO_TYPE: 2 }, { ...FLOW_MSGS, extNav: { kind: "ODOMETRY", count: 10, ageMs: 10 } });
  const plan = planSourceConfiguration(assessCapability(p), p.params);
  assert.equal(plan.combination, "extnav+optflow");
  assert.equal(valueOf(plan, "EK3_SRC2_POSXY"), 6);
  assert.equal(valueOf(plan, "EK3_SRC3_VELXY"), 5);
  assert.equal(valueOf(plan, "EK3_SRC_OPTIONS"), 2);
});

test("no GPS fitted: set 1 is the non-GPS source and no switcher is installed", () => {
  const p = probe({ ...FLOW, GPS1_TYPE: 0 }, { ...FLOW_MSGS, gpsRaw: null });
  const cap = assessCapability(p);
  assert.equal(cap.gps.fitted, false);
  const plan = planSourceConfiguration(cap, p.params);
  assert.equal(valueOf(plan, "EK3_SRC1_VELXY"), 5);
  assert.equal(plan.scriptParams.length, 0);
  assert.ok(isNonGpsSet({ posxy: 0, velxy: 5, posz: 1, velz: 0, yaw: 1 }));
});

test("autopilots other than ArduPilot and PX4 are refused (PX4: gpsDeniedPx4.test.ts)", () => {
  const p = probe(FLOW, FLOW_MSGS, "other");
  assert.equal(planSourceConfiguration(assessCapability(p), p.params).ok, false);
});

test("permissions: configuring is a settings change, switching is flight control", () => {
  assert.equal(apiPermissionForRequest("/api/gps-denied/capability", "GET", {}), "system_settings");
  assert.equal(apiPermissionForRequest("/api/gps-denied/configure", "POST", {}), "system_settings");
  assert.equal(apiPermissionForRequest("/api/gps-denied/source-set", "POST", {}), "flight_control");
});

async function withApp(fn: (base: string, calls: { params: string[][]; vehicle: string[][]; bridge: string[][] }) => Promise<void>, opts: { probe: NavProbe; armed?: boolean }) {
  const calls = { params: [] as string[][], vehicle: [] as string[][], bridge: [] as string[][] };
  __setGpsDeniedBridgeForTests(async (args) => {
    calls.bridge.push(args);
    if (args[0] === "probe") return { ok: true, data: { success: true, ...opts.probe }, error: null };
    if (args[0] === "install-script") return { ok: true, data: { success: true, remotePath: "scripts/mouse_gps_denied.lua" }, error: null };
    if (args[0] === "set-source") return { ok: true, data: { success: true }, error: null };
    return { ok: false, data: null, error: "?" };
  });
  const deps: any = {
    runMavlinkParamBridge: async (args: string[]) => {
      calls.params.push(args);
      return { ok: true, data: { success: true, value: Number(args[args.indexOf("--value") + 1]) } };
    },
    runMavlinkVehicleControl: async (args: string[]) => {
      calls.vehicle.push(args);
      return opts.armed ? { ok: false, error: "Vehicle is armed" } : { ok: true };
    },
    pushDebugEvent: () => {},
  };
  const app = express();
  app.use(express.json());
  registerGpsDeniedRoutes(app, deps);
  const server = app.listen(0);
  try {
    await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, calls);
  } finally {
    server.close();
    __setGpsDeniedBridgeForTests(null);
  }
}

const post = (url: string, body: unknown) => fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

test("route: dry run (the default) writes nothing", async () => {
  await withApp(async (base, calls) => {
    const r = await post(`${base}/api/gps-denied/configure`, { connectionString: "tcp:127.0.0.1:5760" });
    const body = await r.json();
    assert.equal(r.status, 200);
    assert.equal(body.dryRun, true);
    assert.equal(calls.params.length, 0);
    assert.equal(calls.vehicle.length, 0);
  }, { probe: probe(FLOW, FLOW_MSGS) });
});

test("route: apply requires disarmed, writes the changes and installs the switcher", async () => {
  await withApp(async (base, calls) => {
    const r = await post(`${base}/api/gps-denied/configure`, { connectionString: "tcp:127.0.0.1:5760", dryRun: false });
    const body = await r.json();
    assert.equal(r.status, 200, JSON.stringify(body));
    assert.deepEqual(calls.vehicle[0].slice(0, 5), ["action", "--connection", "tcp:127.0.0.1:5760", "--action", "require_disarmed"]);
    const written = calls.params.map((a) => a[a.indexOf("--name") + 1]);
    assert.ok(written.includes("EK3_SRC2_VELXY") && written.includes("SCR_ENABLE"));
    assert.ok(calls.bridge.some((a) => a[0] === "install-script"));
    assert.deepEqual(body.pendingScriptParams, ["GDN_ENABLE", "GDN_SET"]);
    assert.equal(body.rebootRequired, true);
  }, { probe: probe(FLOW, FLOW_MSGS) });
  await withApp(async (base, calls) => {
    const r = await post(`${base}/api/gps-denied/configure`, { connectionString: "tcp:127.0.0.1:5760", dryRun: false });
    assert.equal(r.status, 409);
    assert.equal(calls.params.length, 0, "nothing written while armed");
  }, { probe: probe(FLOW, FLOW_MSGS), armed: true });
});

test("route: nothing usable fitted -> 422 with the reason", async () => {
  await withApp(async (base, calls) => {
    const r = await post(`${base}/api/gps-denied/configure`, { connectionString: "tcp:127.0.0.1:5760", dryRun: false });
    const body = await r.json();
    assert.equal(r.status, 422);
    assert.equal(body.refused, true);
    assert.match(body.error, /No usable non-GPS/);
    assert.equal(calls.params.length, 0);
  }, { probe: probe() });
});

test("route: source-set validates the set", async () => {
  await withApp(async (base, calls) => {
    assert.equal((await post(`${base}/api/gps-denied/source-set`, { connectionString: "tcp:127.0.0.1:5760", set: 4 })).status, 400);
    const ok = await post(`${base}/api/gps-denied/source-set`, { connectionString: "tcp:127.0.0.1:5760", set: 2 });
    assert.equal(ok.status, 200);
    assert.deepEqual(calls.bridge.at(-1), ["set-source", "--connection", "tcp:127.0.0.1:5760", "--set", "2"]);
  }, { probe: probe() });
});
