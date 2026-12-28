/**
 * Critical-motor auto-LAND (owner decision 2026-12-08, server/services/motorAutoLand.ts):
 * the 5 s countdown, the mode lists (never over a pilot), cancel, one LAND per
 * event, re-arming after the alert clears, the opt-out, and the wiring from the
 * telemetry stream. Fake dispatcher and drone lookup: nothing is spawned.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { MotorAlert } from "@shared/motorHealth";
import {
  ARDUPILOT_AUTOLAND_MODES,
  MOTOR_AUTOLAND_COUNTDOWN_MS,
  PX4_AUTOLAND_MODES,
  __setMotorAutoLandDepsForTests,
  autopilotFlying,
  cancelMotorAutoLand,
  clearAllMotorAutoLand,
  motorAutoLandLeaseTarget,
  motorAutoLandStatus,
  noteMotorAutoLandVehicle,
  onMotorAlertChanged,
  MotorAutoLandError,
} from "../../server/services/motorAutoLand";
import { startTelemetryStream, stopAllTelemetryStreams, __setTelemetryStreamDepsForTests } from "../../server/services/telemetryStream";

const CONN = "tcp:127.0.0.1:5760";
const critical: MotorAlert = { level: "critical", motor: 1, source: "outputs", reason: "Motor 1 alone at full output", recommendation: "land now", action: "land_now", at: 0 };
const warning: MotorAlert = { ...critical, level: "warning", action: "land_soon" };
const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};

function setup(t: any, env: NodeJS.ProcessEnv = {}) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let clock = 1_000_000;
  const dispatched: string[] = [];
  const sent: any[] = [];
  __setMotorAutoLandDepsForTests({
    now: () => clock,
    env,
    lookup: async () => ({ connectionString: CONN }),
    dispatch: async (conn) => {
      dispatched.push(conn);
      return { ok: true, ack: 0, ackName: "MAV_RESULT_ACCEPTED" };
    },
  });
  t.after(() => {
    clearAllMotorAutoLand();
    __setMotorAutoLandDepsForTests({ now: null, env: null, lookup: null, dispatch: null });
  });
  const bc = (type: string, data: any) => {
    assert.equal(type, "motor_autoland");
    sent.push(data);
  };
  // The stream sends a motors row (with the mode) ~4 times a second: advance() keeps feeding the last one.
  const live = new Map<string, { flightMode: string; autopilot: string; armed: boolean }>();
  const vehicle = (id: string, flightMode: string, autopilot = "ardupilot", armed = true) => {
    live.set(id, { flightMode, autopilot, armed });
    noteMotorAutoLandVehicle(id, { flightMode, autopilot, armed, modeAgeMs: 100 }, bc, clock);
  };
  const advance = async (ms: number) => {
    for (let done = 0; done < ms; ) {
      const step = Math.min(250, ms - done);
      clock += step;
      t.mock.timers.tick(step);
      done += step;
      for (const [id, v] of live) noteMotorAutoLandVehicle(id, { ...v, modeAgeMs: 100 }, bc, clock);
      await flush();
    }
  };
  const alert = (id: string, a: MotorAlert | null) => onMotorAlertChanged(id, a, bc, clock);
  return { dispatched, sent, bc, advance, vehicle, alert, phases: () => sent.map((m) => m.phase) };
}

test("mode lists: only modes where the autopilot is flying; the autopilot type decides LOITER", () => {
  assert.deepEqual([...ARDUPILOT_AUTOLAND_MODES].sort(), ["AUTO", "GUIDED"]);
  for (const m of ["AUTO", "GUIDED", "guided"]) assert.equal(autopilotFlying("ardupilot", m), true, m);
  for (const m of ["STABILIZE", "ALT_HOLD", "POSHOLD", "ACRO", "LOITER", "SPORT", "RTL", "SMART_RTL", "AUTO_RTL", "LAND", "BRAKE", "CIRCLE", "FOLLOW", "GUIDED_NOGPS", "DRIFT"]) {
    assert.equal(autopilotFlying("ardupilot", m), false, m);
  }
  for (const m of ["MISSION", "OFFBOARD", "LOITER", "AUTO.MISSION", "AUTO.LOITER"]) assert.equal(autopilotFlying("px4", m), true, m);
  for (const m of ["MANUAL", "STABILIZED", "ACRO", "ALTCTL", "POSCTL", "RTL", "LAND", "TAKEOFF", "FOLLOWME"]) assert.equal(autopilotFlying("px4", m), false, m);
  assert.ok(PX4_AUTOLAND_MODES.has("OFFBOARD"));
  assert.equal(autopilotFlying(null, "AUTO"), false, "unknown autopilot: alert only");
  assert.equal(autopilotFlying("ardupilot", ""), false);
});

test("AUTO: critical alert -> 5 s countdown -> LAND through the safety dispatch, once per event", async (t) => {
  const s = setup(t);
  s.vehicle("d1", "AUTO");
  s.alert("d1", critical);
  assert.deepEqual(s.phases(), ["countdown"]);
  assert.equal(s.sent[0].remainingMs, MOTOR_AUTOLAND_COUNTDOWN_MS);
  assert.equal(s.sent[0].mode, "AUTO");
  await flush();
  assert.equal(motorAutoLandLeaseTarget("d1"), CONN, "the cancel route's lease target is the command link");
  await s.advance(4_900);
  s.vehicle("d1", "AUTO");
  assert.deepEqual(s.dispatched, [], "nothing before 5 s");
  await s.advance(100);
  assert.deepEqual(s.dispatched, [CONN]);
  assert.deepEqual(s.phases(), ["countdown", "commanded", "result"]);
  assert.equal(s.sent[2].confirmed, true);
  // the alert changes or repeats: no second LAND for the same event
  s.alert("d1", { ...critical, motor: 2, reason: "changed" });
  await s.advance(10_000);
  assert.equal(s.dispatched.length, 1);
  // cleared -> re-armed -> a new event counts down again
  s.alert("d1", null);
  assert.equal(s.sent.at(-1).phase, "cleared");
  s.vehicle("d1", "GUIDED");
  s.alert("d1", critical);
  await s.advance(5_000);
  assert.equal(s.dispatched.length, 2);
  assert.ok(s.sent.at(-1).eventId > s.sent[0].eventId);
});

test("manual modes: alert only, never LAND (STABILIZE, ALT_HOLD, ArduPilot LOITER, PX4 POSCTL)", async (t) => {
  const s = setup(t);
  for (const [id, mode, ap] of [["a", "STABILIZE", "ardupilot"], ["b", "ALT_HOLD", "ardupilot"], ["c", "LOITER", "ardupilot"], ["d", "POSCTL", "px4"], ["e", "RTL", "ardupilot"]]) {
    s.vehicle(id, mode, ap);
    s.alert(id, critical);
  }
  await s.advance(10_000);
  assert.deepEqual(s.dispatched, []);
  assert.deepEqual(s.phases(), ["skipped", "skipped", "skipped", "skipped", "skipped"]);
  assert.match(s.sent[0].reason, /pilot or another mode in control \(STABILIZE\)/);
});

test("PX4 Hold (AUTO.LOITER) and Offboard are autopilot-flown: LAND after 5 s", async (t) => {
  const s = setup(t);
  s.vehicle("p", "LOITER", "px4");
  s.alert("p", critical);
  await s.advance(5_000);
  assert.deepEqual(s.dispatched, [CONN]);
});

test("the pilot switching to a manual mode during the countdown ends it at once; so does disarming", async (t) => {
  const s = setup(t);
  s.vehicle("d1", "GUIDED");
  s.alert("d1", critical);
  await s.advance(2_000);
  s.vehicle("d1", "ALT_HOLD");
  assert.equal(s.sent.at(-1).phase, "skipped");
  await s.advance(10_000);
  assert.deepEqual(s.dispatched, []);
  s.vehicle("d2", "AUTO");
  s.alert("d2", critical);
  s.vehicle("d2", "AUTO", "ardupilot", false);
  assert.equal(s.sent.at(-1).reason, "vehicle disarmed");
  await s.advance(10_000);
  assert.deepEqual(s.dispatched, []);
});

test("stale or missing telemetry, a warning, or an alert that clears: no LAND", async (t) => {
  const s = setup(t);
  // no mode seen at all
  s.alert("x", critical);
  assert.match(s.sent.at(-1).reason, /no recent telemetry/);
  // mode older than 3 s
  noteMotorAutoLandVehicle("y", { flightMode: "AUTO", autopilot: "ardupilot", armed: true, modeAgeMs: 4_000 }, s.bc);
  s.alert("y", critical);
  assert.match(s.sent.at(-1).reason, /no recent telemetry/);
  // a warning never counts down
  s.vehicle("w", "AUTO");
  s.alert("w", warning);
  // cleared during the countdown
  s.vehicle("z", "AUTO");
  s.alert("z", critical);
  await s.advance(3_000);
  s.alert("z", null);
  assert.equal(s.sent.at(-1).phase, "cleared");
  assert.equal(s.sent.at(-1).duringCountdown, true);
  await s.advance(10_000);
  assert.deepEqual(s.dispatched, []);
  assert.equal(s.sent.some((m) => m.droneId === "w"), false);
});

test("cancel: stops the countdown, nothing is commanded, no re-trigger until the alert clears", async (t) => {
  const s = setup(t);
  s.vehicle("d1", "AUTO");
  s.alert("d1", critical);
  await s.advance(2_000);
  const st = cancelMotorAutoLand("d1", { userId: "u1", name: "Pilot" });
  assert.equal(st.phase, "cancelled");
  assert.equal(s.sent.at(-1).by, "Pilot");
  await s.advance(10_000);
  assert.deepEqual(s.dispatched, []);
  s.alert("d1", { ...critical, reason: "still bad" });
  await s.advance(10_000);
  assert.deepEqual(s.dispatched, [], "same event: still cancelled");
  assert.throws(() => cancelMotorAutoLand("d1", { userId: "u1" }), (e: any) => e instanceof MotorAutoLandError && e.status === 409);
  assert.throws(() => cancelMotorAutoLand("nobody", { userId: "u1" }), MotorAutoLandError);
  assert.equal(motorAutoLandStatus("d1")[0].phase, "cancelled");
});

test("opt-out: MOUSE_MOTOR_AUTOLAND=0 keeps the alert, commands nothing", async (t) => {
  const s = setup(t, { MOUSE_MOTOR_AUTOLAND: "0" });
  s.vehicle("d1", "AUTO");
  s.alert("d1", critical);
  await s.advance(10_000);
  assert.deepEqual(s.phases(), ["disabled"]);
  assert.deepEqual(s.dispatched, []);
});

test("a LAND the vehicle refuses is reported, and no drone link means alert only", async (t) => {
  const s = setup(t);
  __setMotorAutoLandDepsForTests({ dispatch: async () => ({ ok: false, ack: 4, ackName: "MAV_RESULT_FAILED", error: "denied" }) });
  s.vehicle("d1", "AUTO");
  s.alert("d1", critical);
  await s.advance(5_000);
  assert.equal(s.sent.at(-1).phase, "result");
  assert.equal(s.sent.at(-1).confirmed, false);
  __setMotorAutoLandDepsForTests({ lookup: async () => ({ connectionString: "" }) });
  s.vehicle("d2", "AUTO");
  s.alert("d2", critical);
  await s.advance(5_000);
  assert.equal(s.sent.at(-1).phase, "skipped");
  assert.match(s.sent.at(-1).reason, /no command link/);
});

test("wiring: a telemetry stream's thrust-loss STATUSTEXT in GUIDED leads to LAND after 5 s (browser not needed)", async (t) => {
  const s = setup(t);
  const children: any[] = [];
  __setTelemetryStreamDepsForTests({
    spawn: (() => {
      const c: any = new EventEmitter();
      c.stdout = new PassThrough();
      c.stderr = new PassThrough();
      c.kill = () => setImmediate(() => c.emit("close", null, "SIGTERM"));
      children.push(c);
      return c;
    }) as any,
    enforce: (async () => {}) as any,
  });
  const ws: Array<[string, any]> = [];
  try {
    startTelemetryStream({ droneId: "sd", connectionString: "tcp:127.0.0.1:5763", commandConnectionString: CONN, broadcast: (ty, d) => ws.push([ty, d]) });
    const c = children[0];
    const params: Record<string, number> = { FRAME_CLASS: 1, FRAME_TYPE: 1, MOT_PWM_MIN: 1000, MOT_PWM_MAX: 2000 };
    for (let i = 1; i <= 4; i++) params[`SERVO${i}_FUNCTION`] = 32 + i;
    const motors = { type: "motors", armed: true, servo: [1500, 1500, 1500, 1500], flightMode: "GUIDED", autopilot: "ardupilot", modeAgeMs: 50 };
    c.stdout.write(JSON.stringify({ type: "frame", params }) + "\n");
    c.stdout.write(JSON.stringify(motors) + "\n");
    c.stdout.write(JSON.stringify({ type: "statustext", severity: 2, text: "Potential Thrust Loss (1)" }) + "\n");
    c.stdout.write(JSON.stringify(motors) + "\n");
    await flush();
    const al = ws.filter(([ty]) => ty === "motor_autoland").map(([, d]) => d);
    assert.equal(al[0]?.phase, "countdown", JSON.stringify(ws.map(([ty]) => ty)));
    assert.equal(al[0].droneId, "sd");
    for (let i = 0; i < 20; i++) {
      c.stdout.write(JSON.stringify(motors) + "\n");
      await s.advance(250);
    }
    assert.deepEqual(s.dispatched, [CONN], "LAND on the drone's command link, not the stream link");
  } finally {
    stopAllTelemetryStreams();
    __setTelemetryStreamDepsForTests({ spawn: null, enforce: null });
  }
});
