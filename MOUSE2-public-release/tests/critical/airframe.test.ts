/**
 * Airframe detection, profiles, motor-matrix generation (shared/airframe.ts),
 * motor-health detection (shared/motorHealth.ts) and the stream pipeline that
 * feeds the clients (server/services/motorTelemetry.ts).
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  AIRFRAME_PROFILES,
  DEFAULT_PENTA_GEOMETRY,
  detectAirframe,
  generateMotorMatrixLua,
  layoutFor,
  motorChannels,
  motorFunctionFor,
  motorNumberForFunction,
  validateGeometry,
} from "../../shared/airframe";
import { MotorHealthMonitor, type MotorFrameInfo } from "../../shared/motorHealth";
import { MotorTelemetryPipeline } from "../../server/services/motorTelemetry";

const servoFns = (fns: Record<number, number>) => Object.fromEntries(Object.entries(fns).map(([ch, fn]) => [`SERVO${ch}_FUNCTION`, fn]));
const seqMotors = (n: number, from = 1) => Object.fromEntries(Array.from({ length: n }, (_, i) => [i + from, 33 + i]));

test("motor output functions map to ArduPilot motor numbers (SRV_Channel.h)", () => {
  assert.equal(motorNumberForFunction(33), 1);
  assert.equal(motorNumberForFunction(40), 8);
  assert.equal(motorNumberForFunction(82), 9);
  assert.equal(motorNumberForFunction(85), 12);
  assert.equal(motorNumberForFunction(160), 13);
  assert.equal(motorNumberForFunction(179), 32);
  for (const fn of [0, 1, 32, 41, 81, 86, 159, 180]) assert.equal(motorNumberForFunction(fn), null, String(fn));
  for (let m = 1; m <= 32; m++) assert.equal(motorNumberForFunction(motorFunctionFor(m)!), m);
});

test("layouts are ArduPilot's: quad X motor 1 front-right CCW, hexa X motor 1 right CW, factors cos(angle+90)/cos(angle)", () => {
  const qx = layoutFor(1, 1)!;
  assert.deepEqual(qx.motors.map((m) => m.angleDeg), [45, -135, -45, 135]);
  assert.deepEqual(qx.motors.map((m) => m.yaw), [1, 1, -1, -1]);
  assert.ok(Math.abs(qx.motors[0].roll + Math.SQRT1_2) < 1e-6);
  assert.ok(Math.abs(qx.motors[0].pitch - Math.SQRT1_2) < 1e-6);
  const hx = layoutFor(2, 1)!;
  assert.deepEqual(hx.motors.map((m) => m.angleDeg), [90, -90, -30, 150, 30, -150]);
  assert.equal(layoutFor(5, 3)!.label, "Y6", "Y6 default layout for types other than Y6B/Y6F");
  assert.equal(layoutFor(5, 10)!.label, "Y6B");
  assert.equal(layoutFor(5, 11), null, "Y6F is not modelled");
  assert.deepEqual(layoutFor(7, 0)!.motors.map((m) => m.motor), [1, 2, 4], "tricopter uses motors 1, 2 and 4");
  // A symmetric frame sums to zero roll and pitch.
  for (const [c, t] of [[1, 0], [1, 1], [2, 0], [2, 1], [3, 0], [3, 1]]) {
    const l = layoutFor(c, t)!;
    assert.ok(Math.abs(l.motors.reduce((a, m) => a + m.roll, 0)) < 1e-6, `${c}:${t} roll`);
    assert.ok(Math.abs(l.motors.reduce((a, m) => a + m.pitch, 0)) < 1e-6, `${c}:${t} pitch`);
  }
});

test("detection: the motor count comes from the flight controller, for 3 to 8 motors", () => {
  const cases: Array<[string, Record<string, number>, number, boolean]> = [
    ["tri", { FRAME_CLASS: 7, FRAME_TYPE: 0, ...servoFns({ 1: 33, 2: 34, 4: 36, 7: 39 }) }, 3, false],
    ["quad", { FRAME_CLASS: 1, FRAME_TYPE: 1, ...servoFns(seqMotors(4)) }, 4, false],
    ["penta (scripting)", { FRAME_CLASS: 15, FRAME_TYPE: 0, SCR_ENABLE: 1, ...servoFns(seqMotors(5)) }, 5, false],
    ["hexa", { FRAME_CLASS: 2, FRAME_TYPE: 1, ...servoFns(seqMotors(6)) }, 6, true],
    ["y6", { FRAME_CLASS: 5, FRAME_TYPE: 0, ...servoFns(seqMotors(6)) }, 6, true],
    ["octa", { FRAME_CLASS: 3, FRAME_TYPE: 1, ...servoFns(seqMotors(8)) }, 8, true],
  ];
  for (const [name, params, count, tolerant] of cases) {
    const d = detectAirframe(params);
    assert.equal(d.motorCount, count, name);
    assert.equal(d.status, "ok", `${name}: ${d.warnings.join("; ")}`);
    assert.equal(d.motorLossTolerant, tolerant, name);
    assert.equal(motorChannels(d).length, count, name);
  }
});

test("detection: motors on remapped outputs, missing motors and a missing tail servo are reported", () => {
  // Hexa with motors on AUX outputs 9-14 (common on Pixhawk with a main/aux split).
  const remapped = detectAirframe({ FRAME_CLASS: 2, FRAME_TYPE: 1, ...servoFns({ 9: 33, 10: 34, 11: 35, 12: 36, 13: 37, 14: 38 }) });
  assert.equal(remapped.status, "ok");
  assert.deepEqual(motorChannels(remapped).map((m) => m.channel), [9, 10, 11, 12, 13, 14]);
  const missing = detectAirframe({ FRAME_CLASS: 3, FRAME_TYPE: 1, ...servoFns(seqMotors(7)) });
  assert.equal(missing.status, "incomplete");
  assert.deepEqual(missing.missingMotors, [8]);
  const tri = detectAirframe({ FRAME_CLASS: 7, FRAME_TYPE: 0, ...servoFns({ 1: 33, 2: 34, 4: 36 }) });
  assert.equal(tri.tailServo, false);
  assert.equal(tri.status, "incomplete");
  assert.ok(tri.warnings.some((w) => /Motor7/.test(w)));
  const heli = detectAirframe({ FRAME_CLASS: 6 });
  assert.equal(heli.status, "unsupported");
  assert.equal(heli.motorCount, null);
  assert.equal(detectAirframe({}).status, "unknown");
  const coRotating = detectAirframe({ FRAME_CLASS: 4, FRAME_TYPE: 20, ...servoFns(seqMotors(8)) });
  assert.equal(coRotating.motorLossTolerant, false, "ArduPilot skips motor-loss handling on co-rotating frames");
});

test("profiles: 3, 4, 5, 6 and 8 motors, no ESC protocol forced, no phantom penta_x", () => {
  const counts = new Set(Object.values(AIRFRAME_PROFILES).map((p) => p.motors));
  for (const n of [3, 4, 5, 6, 8]) assert.ok(counts.has(n), `no ${n}-motor profile`);
  for (const [id, p] of Object.entries(AIRFRAME_PROFILES)) {
    assert.ok(Number.isInteger(p.params.FRAME_CLASS), id);
    assert.equal(p.params.MOT_PWM_TYPE, undefined, `${id} must not force an ESC protocol`);
    // What the profile writes is what detection reads back.
    const outputs = p.params.FRAME_CLASS === 7 ? servoFns({ 1: 33, 2: 34, 4: 36, 7: 39 }) : servoFns(seqMotors(p.motors));
    const d = detectAirframe({ ...p.params, ...outputs });
    assert.equal(d.motorCount, p.motors, id);
    assert.equal(d.motorLossTolerant, p.motorLossTolerant, id);
  }
  assert.equal(AIRFRAME_PROFILES.penta_x, undefined);
  assert.equal(AIRFRAME_PROFILES.penta.params.FRAME_CLASS, 15);
  assert.equal(AIRFRAME_PROFILES.penta.params.SCR_ENABLE, 1);
});

test("motor matrix Lua: ArduPilot's add_motor factors, init(n), and refusals for unflyable geometry", () => {
  const lua = generateMotorMatrixLua(DEFAULT_PENTA_GEOMETRY, "penta");
  // Nose motor, CW: roll cos(0+90)=0, pitch cos(0)=1, yaw -1 (AP_MOTORS_MATRIX_YAW_FACTOR_CW), test order 1.
  assert.match(lua, /MotorsMatrix:add_motor_raw\(0, 0, 1, -1, 1\)/);
  // 72 deg, CCW: roll cos(162) = -0.951057, pitch cos(72) = 0.309017.
  assert.match(lua, /MotorsMatrix:add_motor_raw\(1, -0.951057, 0.309017, 1, 2\)/);
  assert.match(lua, /assert\(MotorsMatrix:init\(5\)/);
  assert.match(lua, /motors:set_frame_string\("penta"\)/);
  assert.equal((lua.match(/add_motor_raw/g) || []).length, 5);
  assert.deepEqual(validateGeometry(DEFAULT_PENTA_GEOMETRY), []);
  assert.ok(validateGeometry([{ angleDeg: 0, spin: "cw" }, { angleDeg: 180, spin: "ccw" }]).length > 0, "two motors");
  assert.ok(validateGeometry(DEFAULT_PENTA_GEOMETRY.map((m) => ({ ...m, spin: "cw" }))).some((e) => /yaw/.test(e)));
  assert.ok(validateGeometry([0, 10, 20, 30, 40].map((a, i) => ({ angleDeg: a, spin: i % 2 ? "cw" : "ccw" }))).length > 0, "all on one side");
  assert.ok(validateGeometry(DEFAULT_PENTA_GEOMETRY.map((m) => ({ ...m, testOrder: 1 }))).some((e) => /unique/.test(e)));
  assert.ok(validateGeometry(DEFAULT_PENTA_GEOMETRY.map((m, i) => (i === 1 ? { ...m, angleDeg: Number.NaN } : m))).length > 0);
  assert.throws(() => generateMotorMatrixLua([], "x"), RangeError);
  // Name injection into the Lua string is stripped.
  assert.match(generateMotorMatrixLua(DEFAULT_PENTA_GEOMETRY, 'a")os.exit()--'), /set_frame_string\("aos.exit--"\)/);
});

const hexaFrame: MotorFrameInfo = { motorCount: 6, motors: [1, 2, 3, 4, 5, 6].map((m) => ({ motor: m, channel: m })), motorLossTolerant: true, pwmMin: 1000, pwmMax: 2000 };
const quadFrame: MotorFrameInfo = { motorCount: 4, motors: [1, 2, 3, 4].map((m) => ({ motor: m, channel: m })), motorLossTolerant: false, pwmMin: 1000, pwmMax: 2000 };

function run(mon: MotorHealthMonitor, frameN: number, from: number, to: number, servoAt: (t: number) => number[], armed = true, esc?: (t: number) => any[]) {
  let last;
  for (let t = from; t <= to; t += 100) last = mon.update({ t, armed, servo: servoAt(t), esc: esc?.(t) });
  return last!;
}

test("motor health: one output pinned high while the others drop raises a critical alert after it is sustained", () => {
  const mon = new MotorHealthMonitor();
  mon.setFrame(hexaFrame);
  const hover = () => [1450, 1450, 1450, 1450, 1450, 1450];
  assert.equal(run(mon, 6, 0, 5000, hover).alert, null, "steady hover");
  // A one-second manoeuvre with one motor high is not a failure.
  assert.equal(run(mon, 6, 5100, 6000, () => [1950, 1500, 1500, 1500, 1500, 1500]).alert, null, "short spike");
  run(mon, 6, 6100, 7000, hover);
  // Motor 1 lost: the controller pins it while the rest drop.
  const failed = () => [2000, 1400, 1500, 1450, 1420, 1550];
  const early = mon.update({ t: 7100, armed: true, servo: failed() });
  assert.equal(early.alert, null);
  const upd = run(mon, 6, 7200, 9000, failed);
  assert.equal(upd.alert?.level, "critical");
  assert.equal(upd.alert?.motor, 1);
  assert.equal(upd.alert?.source, "outputs");
  assert.equal(upd.alert?.action, "land_now", "a hexa flies on 5 motors, but SITL showed it can sink ~10 m doing so");
  assert.match(upd.alert?.recommendation ?? "", /remaining motors/);
  assert.equal(upd.motors[0].status, "error");
  // Stays latched through brief recovery, clears after a sustained recovery.
  assert.equal(run(mon, 6, 9100, 10000, hover).alert?.motor, 1);
  assert.equal(run(mon, 6, 10100, 15000, hover).alert, null, "cleared after the filtered output settles plus recoverMs");
});

test("motor health: on a quad the advice is land now; disarm clears", () => {
  const mon = new MotorHealthMonitor();
  mon.setFrame(quadFrame);
  const upd = run(mon, 4, 0, 3000, () => [1980, 1300, 1600, 1350]);
  assert.equal(upd.alert?.action, "land_now");
  assert.equal(upd.alert?.motor, 1);
  assert.equal(run(mon, 4, 3100, 3200, () => [1000, 1000, 1000, 1000], false).alert, null);
});

test("motor health: all motors near full output is a thrust-limit warning, not a motor failure", () => {
  const mon = new MotorHealthMonitor();
  mon.setFrame(quadFrame);
  const upd = run(mon, 4, 0, 3000, () => [1960, 1950, 1970, 1955]);
  assert.equal(upd.alert?.level, "warning");
  assert.equal(upd.alert?.motor, null);
});

test("motor health: ESC reporting ~0 RPM while commanded, and ArduPilot's own thrust-loss text", () => {
  const mon = new MotorHealthMonitor();
  mon.setFrame(hexaFrame);
  const esc = (t: number) => [0, 1, 2, 3, 4, 5].map((i) => ({ rpm: i === 2 ? 0 : 6000, at: t }));
  const upd = run(mon, 6, 0, 1000, () => [1500, 1500, 1500, 1500, 1500, 1500], true, esc);
  assert.equal(upd.alert?.source, "esc");
  assert.equal(upd.alert?.motor, 3);

  // ESC telemetry with no RPM source (ArduPilot SITL; ESCs reporting only
  // voltage/current/temperature): every motor reads 0 RPM in a normal hover.
  // That is not a motor failure (seen as a false alarm in SITL before this check).
  const monNoRpm = new MotorHealthMonitor();
  monNoRpm.setFrame(hexaFrame);
  const noRpm = (t: number) => [0, 1, 2, 3, 4, 5].map(() => ({ rpm: 0, voltage: 16.8, at: t }));
  assert.equal(run(monNoRpm, 6, 0, 5000, () => [1590, 1590, 1590, 1590, 1590, 1590], true, noRpm).alert, null);

  const mon2 = new MotorHealthMonitor();
  mon2.setFrame(quadFrame);
  assert.equal(mon2.onStatusText("Potential Thrust Loss (2)", 0), true);
  const u2 = mon2.update({ t: 100, armed: true, servo: [1500, 1500, 1500, 1500] });
  assert.equal(u2.alert?.source, "autopilot");
  assert.equal(u2.alert?.motor, 2);
  assert.equal(u2.alert?.action, "land_now");
  assert.equal(u2.alertChanged, true);
  assert.equal(mon2.onStatusText("PreArm: Throttle below failsafe", 0), false);
});

test("pipeline: frame row sets the motor map, motors rows produce motor_telemetry and motor_alert", () => {
  const p = new MotorTelemetryPipeline();
  const ev = p.handleRow({ type: "frame", params: { FRAME_CLASS: 7, FRAME_TYPE: 0, ...servoFns({ 1: 33, 2: 34, 4: 36, 7: 39 }) } }, 0);
  assert.equal(ev[0].type, "airframe");
  let t = 1000;
  const out: any[] = [];
  for (; t < 4000; t += 100) out.push(...p.handleRow({ type: "motors", armed: true, throttle: 60, servo: [1990, 1300, 0, 1350, 0, 0, 1500] }, t));
  const tele = out.filter((e) => e.type === "motor_telemetry");
  assert.ok(tele.length >= 4 && tele.length <= 8, `rate-limited to ~2 Hz plus alert changes, got ${tele.length}`);
  assert.equal(tele[0].data.motorCount, 3);
  assert.deepEqual(tele[0].data.motors.map((m: any) => m.motor), [1, 2, 4]);
  assert.deepEqual(tele[0].data.motors.map((m: any) => m.pwm), [1990, 1300, 1350], "motor 4 read from output 4, not output 3");
  const alert = out.find((e) => e.type === "motor_alert");
  assert.equal(alert?.data.alert.motor, 1);
  assert.equal(alert?.data.alert.action, "land_now", "a tricopter cannot lose a motor");
});
