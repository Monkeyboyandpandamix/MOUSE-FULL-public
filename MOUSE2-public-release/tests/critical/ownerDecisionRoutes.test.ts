/**
 * Owner decisions 2026-12-08 over HTTP (createApp() + the fake process spawner):
 *  A. POST /api/motor-autoland/:droneId/cancel: flight_control, the command
 *     lease on the drone's command link (no emergency override: cancelling a
 *     LAND is not a safety action), 409 with no countdown.
 *  B. POST /api/follow/start passes videoLostRtlS to the follow program.
 *  C. POST /api/follow/px4-offboard-loss-hold: system_settings, lease, spawns
 *     `follow px4-offboard-loss-hold`, reports the read-back; an armed vehicle
 *     (the program refuses) is a 409.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { useRouteHarness, onBridge, calls, argOf, CONN } from "./support/routeHarness";
import { commandLeases, acquireCommandLease, getCommandLease } from "../../server/routes/shared";
import {
  __setMotorAutoLandDepsForTests,
  clearAllMotorAutoLand,
  motorAutoLandStatus,
  noteMotorAutoLandVehicle,
  onMotorAlertChanged,
} from "../../server/services/motorAutoLand";
import type { MotorAlert } from "@shared/motorHealth";

delete process.env.MOUSE_ENABLE_AI_FOLLOW;
const h = useRouteHarness();
const post = (p: string, role: "admin" | "operator" | "viewer" | undefined, body: unknown = {}) => h.call("POST", p, { role, body });
const critical: MotorAlert = { level: "critical", motor: 3, source: "outputs", reason: "r", recommendation: "land now", action: "land_now", at: 0 };
const sent: any[] = [];
const bc = (_t: string, d: any) => void sent.push(d);
const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};

__setMotorAutoLandDepsForTests({ lookup: async () => ({ connectionString: CONN }), dispatch: async () => ({ ok: true, ack: 0 }) });
after(() => {
  clearAllMotorAutoLand();
  __setMotorAutoLandDepsForTests({ lookup: null, dispatch: null });
});

async function countdown(droneId: string) {
  noteMotorAutoLandVehicle(droneId, { flightMode: "AUTO", autopilot: "ardupilot", armed: true, modeAgeMs: 0 }, bc);
  onMotorAlertChanged(droneId, null, bc);
  onMotorAlertChanged(droneId, critical, bc);
  await flush();
  assert.equal(motorAutoLandStatus(droneId)[0].phase, "countdown");
}

test("A: cancel needs a session and flight_control; status needs view_telemetry", async () => {
  await countdown("dA");
  assert.equal((await post("/api/motor-autoland/dA/cancel", undefined)).status, 401);
  assert.equal((await post("/api/motor-autoland/dA/cancel", "viewer")).status, 403);
  const st = await h.call("GET", "/api/motor-autoland/status", { role: "viewer" });
  assert.equal(st.status, 200);
  assert.equal(st.json.autoland.find((s: any) => s.droneId === "dA").phase, "countdown");
  assert.equal(motorAutoLandStatus("dA")[0].phase, "countdown", "still counting");
  clearAllMotorAutoLand();
});

test("A: another user's lease wins, even with emergency_override; the holder cancels and keeps the lease", async () => {
  commandLeases.clear();
  await countdown("dB");
  acquireCommandLease(CONN, "someone-else", "Other pilot");
  const r = await post("/api/motor-autoland/dB/cancel", "operator");
  assert.equal(r.status, 409, r.text);
  assert.match(r.json.error, /Other pilot/);
  const adm = await post("/api/motor-autoland/dB/cancel", "admin");
  assert.equal(adm.status, 409, "cancelling a LAND is not an emergency action");
  assert.equal(motorAutoLandStatus("dB")[0].phase, "countdown");

  commandLeases.clear();
  const ok = await post("/api/motor-autoland/dB/cancel", "operator");
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.json.autoland.phase, "cancelled");
  assert.equal(sent.at(-1).phase, "cancelled");
  assert.ok(getCommandLease(CONN), "the canceller now holds the lease");
  // nothing left to cancel
  assert.equal((await post("/api/motor-autoland/dB/cancel", "operator")).status, 409);
  assert.equal((await post("/api/motor-autoland/nope/cancel", "operator")).status, 409);
  commandLeases.clear();
  clearAllMotorAutoLand();
});

const SIM = {
  connectionString: CONN,
  camera: { source: "synthetic", gimbal: "none", pitchDeg: -35 },
  detector: { backend: "sim" },
  simTarget: { start_n: 25, speed_mps: 2 },
  leash: { maxDistanceM: 150, maxAltitudeM: 60 },
};

test("B: videoLostRtlS goes to the follow program (default 300 s, 5-3600 s)", async () => {
  commandLeases.clear();
  onBridge(() => ({ hang: true }));
  const n = calls.length;
  const bad = await post("/api/follow/start", "operator", { ...SIM, videoLostRtlS: 2 });
  assert.equal(bad.status, 400);
  const r = await post("/api/follow/start", "operator", { ...SIM, videoLostRtlS: 20 });
  assert.equal(r.status, 200, r.text);
  const c = calls.slice(n).find((x) => x.script === "follow")!;
  assert.equal(argOf(c, "--video-lost-rtl-s"), "20");
  await post("/api/follow/stop", "operator", { connectionString: CONN });
  commandLeases.clear();
});

test("C: set COM_OBL_RC_ACT to Hold: permissions, lease, read-back and the armed refusal", async () => {
  // wait for the follow session of the previous test to end
  for (let i = 0; i < 100 && (await h.call("GET", "/api/follow/status", { role: "viewer" })).json.sessions.some((s: any) => s.running); i++) {
    await new Promise((res) => setTimeout(res, 100));
  }
  commandLeases.clear();
  const P = "/api/follow/px4-offboard-loss-hold";
  const n = calls.length;
  assert.equal((await post(P, undefined, { connectionString: CONN })).status, 401);
  assert.equal((await post(P, "viewer", { connectionString: CONN })).status, 403);
  assert.equal((await post(P, "operator", {})).status, 400);
  assert.equal((await post(P, "operator", { connectionString: "tcp:1.2.3.4:5760;rm -rf /" })).status, 400);
  acquireCommandLease(CONN, "someone-else", "Other pilot");
  assert.equal((await post(P, "operator", { connectionString: CONN })).status, 409);
  commandLeases.clear();
  assert.equal(calls.slice(n).filter((c) => c.script === "follow").length, 0, "nothing spawned so far");

  onBridge((c) => (c.script === "follow" ? { stdout: { success: true, previous: 0, value: 5, valueName: "Hold", changed: true } } : undefined));
  const ok = await post(P, "operator", { connectionString: CONN });
  assert.equal(ok.status, 200, ok.text);
  assert.deepEqual({ s: ok.json.success, p: ok.json.previous, v: ok.json.value }, { s: true, p: 0, v: 5 });
  const c = calls.slice(n).find((x) => x.script === "follow")!;
  assert.equal(c.args[1], "px4-offboard-loss-hold");
  assert.equal(argOf(c, "--connection"), CONN);

  onBridge((x) => (x.script === "follow" ? { stdout: { success: false, error: "vehicle is armed: COM_OBL_RC_ACT is only changed while disarmed" }, code: 1 } : undefined));
  commandLeases.clear();
  const armed = await post(P, "operator", { connectionString: CONN });
  assert.equal(armed.status, 409);
  assert.match(armed.json.error, /armed/);

  // a read-back that is not Hold is a failure even if the program said success
  onBridge((x) => (x.script === "follow" ? { stdout: { success: true, previous: 0, value: 0 } } : undefined));
  commandLeases.clear();
  const wrong = await post(P, "operator", { connectionString: CONN });
  assert.equal(wrong.status, 409);
  assert.equal(wrong.json.success, false);
  commandLeases.clear();
});
