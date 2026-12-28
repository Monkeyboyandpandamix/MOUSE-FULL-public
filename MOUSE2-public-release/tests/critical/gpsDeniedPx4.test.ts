/**
 * GPS-denied navigation on PX4 (shared/gpsDeniedPx4.ts): capability, EKF2
 * fusion plan (flow / vision fused alongside GPS, no source sets), and the
 * configure route's PX4 path (typed writes through the GPS-denied bridge).
 */
import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import type { AddressInfo } from "node:net";
import { assessCapability, planSourceConfiguration, fcNavigationSource, type NavProbe } from "../../shared/gpsDenied";
import { px4EstimatorFlagsToEkfFlags, PX4_SENS_EN } from "../../shared/gpsDeniedPx4";
import { registerGpsDeniedRoutes, __setGpsDeniedBridgeForTests } from "../../server/routes/gpsDenied";

/** PX4 v1.18 defaults for the parameters the probe reads. */
const PX4_DEFAULTS: Record<string, number> = {
  EKF2_EN: 1, EKF2_SENS_EN: 8191, EKF2_GPS_CTRL: 7, EKF2_OF_CTRL: 1, EKF2_EV_CTRL: 0, EKF2_RNG_CTRL: 1,
  EKF2_HGT_REF: 1, EKF2_BARO_CTRL: 1, EKF2_MAG_TYPE: 0, EKF2_EV_DELAY: 0, EKF2_OF_DELAY: 20, EKF2_EV_QMIN: 0,
  COM_POS_FS_EPH: 5, COM_VEL_FS_EVH: 1, COM_GNSSLOSS_ACT: 0, SYS_HAS_NUM_GNSS: 0,
};
const gps = { fixType: 3, satellites: 12, ephM: 0.8, velAccM: 0.2, ageMs: 100 };
const FLOW_MSGS = { opticalFlow: { quality: 200, count: 30, ageMs: 50 }, distanceSensors: [{ orientation: 25, currentM: 1.2, minM: 0.1, maxM: 10, ageMs: 50 }] };
const VIO_MSGS = { extNav: { kind: "ODOMETRY", count: 40, ageMs: 30 }, vioHeartbeat: true };

function probe(params: Record<string, number> = {}, messages: NavProbe["messages"] = {}): NavProbe {
  return { autopilot: "px4", params: { ...PX4_DEFAULTS, ...params }, listenedS: 6, messages: { gpsRaw: gps, ...messages } };
}
const plan = (p: NavProbe, opts = {}) => planSourceConfiguration(assessCapability(p), p.params, opts);
const val = (pl: ReturnType<typeof plan>, name: string) => pl.params.find((c) => c.name === name)?.value;

test("PX4 optical flow: fused alongside GPS, height off GPS, failsafe kept, no source sets", () => {
  const p = probe({ EKF2_SENS_EN: 8191 & ~PX4_SENS_EN.OF, EKF2_RNG_CTRL: 0 }, FLOW_MSGS);
  const cap = assessCapability(p);
  assert.equal(cap.autopilot, "px4");
  assert.equal(cap.combination, "optflow");
  const pl = plan(p);
  assert.equal(pl.ok, true);
  assert.equal(val(pl, "EKF2_OF_CTRL"), 1);
  assert.equal(val(pl, "EKF2_RNG_CTRL"), 1);
  assert.equal(val(pl, "EKF2_SENS_EN"), 8191);
  assert.equal(val(pl, "EKF2_HGT_REF"), 0);
  assert.equal(val(pl, "COM_POS_FS_EPH"), 5);
  assert.ok(!pl.params.some((c) => c.name.startsWith("EK3_") || c.name === "SCR_ENABLE"), "nothing ArduPilot");
  assert.equal(pl.requiresReboot, true, "EKF2_HGT_REF is reboot_required");
  assert.deepEqual(pl.scriptParams, []);
  assert.ok(pl.fusion && pl.fusion.some((f) => /GPS/.test(f)) && pl.fusion.some((f) => /optical flow/.test(f)));
  assert.match(pl.switching, /nothing is switched/);
  assert.ok(!pl.changes.some((c) => c.name === "EKF2_GPS_CTRL"), "GPS fusion is never touched");
});

test("PX4 VIO: EKF2_EV_CTRL = position + velocity, yaw only without a compass; EV_DELAY on request", () => {
  const p = probe({ EKF2_HGT_REF: 0 }, VIO_MSGS);
  const pl = plan(p);
  assert.equal(pl.combination, "extnav");
  assert.equal(val(pl, "EKF2_EV_CTRL"), 1 | 4);
  assert.equal(pl.requiresReboot, false, "vision buffers are allocated on the first sample");
  assert.ok(pl.warnings.some((w) => /EKF2_EV_DELAY = 0/.test(w)));
  const pl2 = plan(probe({ EKF2_HGT_REF: 0, EKF2_MAG_TYPE: 5 }, VIO_MSGS), { evDelayMs: 40 });
  assert.equal(val(pl2, "EKF2_EV_CTRL"), 1 | 4 | 8);
  assert.equal(val(pl2, "EKF2_EV_DELAY"), 40);
  assert.equal(pl2.requiresReboot, true);
});

test("PX4: nothing fitted -> refused; failsafe only re-enables a disabled position failsafe", () => {
  const p = probe({ COM_POS_FS_EPH: -1 });
  const pl = plan(p);
  assert.equal(pl.ok, false);
  assert.equal(pl.changes.length, 0);
  const fs = plan(p, { failsafeOnly: true });
  assert.deepEqual(fs.changes.map((c) => [c.name, c.value]), [["COM_POS_FS_EPH", 5]]);
  assert.equal(plan(probe({ EKF2_EN: 0 }, FLOW_MSGS)).ok, false, "EKF2 disabled");
});

test("PX4: GNSS-loss action is reported, never weakened", () => {
  const pl = plan(probe({ COM_GNSSLOSS_ACT: 2, SYS_HAS_NUM_GNSS: 1 }, FLOW_MSGS));
  assert.ok(!pl.params.some((c) => c.name === "COM_GNSSLOSS_ACT"));
  assert.ok(pl.warnings.some((w) => /COM_GNSSLOSS_ACT = 2/.test(w)));
});

test("PX4 estimator flags and fused sources drive the navigation source", () => {
  assert.equal(px4EstimatorFlagsToEkfFlags(1024 | 16 | 8), 32768 | 16 | 8);
  assert.equal(fcNavigationSource({ gpsFixType: 0, ekfFlags: 8, fusedSources: ["of", "rng", "baro"] }), "non_gps");
  assert.equal(fcNavigationSource({ gpsFixType: 3, gpsSatellites: 10, ekfFlags: 24, fusedSources: ["gps", "of"] }), "gps");
  assert.equal(fcNavigationSource({ gpsFixType: 0, ekfFlags: 3, fusedSources: ["baro"] }), "none");
});

test("route (PX4): writes through the typed PX4 writer, never the generic bridge, never set-source", async () => {
  const bridge: string[][] = [];
  const params: string[][] = [];
  __setGpsDeniedBridgeForTests(async (args) => {
    bridge.push(args);
    if (args[0] === "probe") return { ok: true, data: { success: true, ...probe({}, FLOW_MSGS) }, error: null };
    if (args[0] === "set-params") {
      const items = JSON.parse(args[args.indexOf("--params") + 1]);
      return { ok: true, data: { success: true, applied: items, failed: [] }, error: null };
    }
    return { ok: false, data: null, error: "?" };
  });
  const deps: any = {
    runMavlinkParamBridge: async (args: string[]) => { params.push(args); return { ok: true, data: {} }; },
    runMavlinkVehicleControl: async () => ({ ok: true }),
    pushDebugEvent: () => {},
  };
  const app = express();
  app.use(express.json());
  registerGpsDeniedRoutes(app, deps);
  const server = app.listen(0);
  try {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const bad = await fetch(`${base}/api/gps-denied/configure`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ connectionString: "udp:x", evDelayMs: 900 }) });
    assert.equal(bad.status, 400);
    const r = await fetch(`${base}/api/gps-denied/configure`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ connectionString: "udp:x", dryRun: false }) });
    const body = await r.json();
    assert.equal(r.status, 200, JSON.stringify(body));
    assert.equal(params.length, 0, "generic REAL32 writer not used on PX4");
    assert.ok(bridge.some((a) => a[0] === "set-params"));
    assert.ok(!bridge.some((a) => a[0] === "install-script" || a[0] === "set-source"));
    assert.deepEqual(body.applied.map((a: any) => a.name), ["EKF2_HGT_REF"]);
    assert.equal(body.rebootRequired, true);
  } finally {
    server.close();
    __setGpsDeniedBridgeForTests(null);
  }
});
