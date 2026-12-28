/**
 * The output rule of the motor-health monitor (shared/motorHealth.ts, FRAME-HW)
 * against ArduCopter SITL recordings (tests/critical/fixtures/motor_outputs_sitl.json,
 * made by tests/sitl/record_motor_outputs.py): normal flight on 3, 4, 6 and 8
 * motor frames must raise nothing; a motor at reduced or zero thrust must be
 * named. Only the motor rows are replayed (no STATUSTEXT), so every alert here
 * comes from the app's own rules, not from ArduPilot's "Potential Thrust Loss".
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { MotorHealthMonitor, type MotorAlert, type MotorFrameInfo } from "../../shared/motorHealth";
import { MotorTelemetryPipeline } from "../../server/services/motorTelemetry";

type Row = [number, number[], number | null, number | null, number | null];
interface Recording { frame: Record<string, number>; phases: Array<{ phase: string; rows: Row[] }> }
const fixture: { recordings: Record<string, Recording> } = JSON.parse(
  readFileSync(path.join(process.cwd(), "tests/critical/fixtures/motor_outputs_sitl.json"), "utf-8"),
);

const FAILURE_PHASES = /^motor1_|^end$/;

interface PhaseResult { phase: string; alerts: Array<{ atMs: number; alert: MotorAlert }>; peakScore: number; startMs: number }

function replay(rec: Recording): PhaseResult[] {
  const p = new MotorTelemetryPipeline();
  p.handleRow({ type: "frame", params: rec.frame }, 0);
  const out: PhaseResult[] = [];
  for (const ph of rec.phases) {
    const res: PhaseResult = { phase: ph.phase, alerts: [], peakScore: 0, startMs: ph.rows[0][0] };
    for (const [t, servo, roll, pitch, climb] of ph.rows) {
      for (const ev of p.handleRow({ type: "motors", armed: true, servo, roll, pitch, climb }, t)) {
        if (ev.type === "motor_alert" && ev.data.alert) res.alerts.push({ atMs: t - res.startMs, alert: ev.data.alert });
      }
      res.peakScore = Math.max(res.peakScore, p.getMonitor().debug()?.score ?? 0);
    }
    out.push(res);
  }
  return out;
}

const names = Object.keys(fixture.recordings);

test("SITL fixture covers tri, quad, hexa and octa, each with normal flight and a motor-1 loss", () => {
  for (const f of ["tri", "quad", "hexa", "octa"]) assert.ok(names.some((n) => n.startsWith(f)), `no ${f} recording`);
  for (const n of names) {
    const phases = fixture.recordings[n].phases.map((p) => p.phase);
    for (const p of ["hover", "yaw_full_right", "althold_full_roll_left_yaw", "wind_12ms_turb", "motor1_total_loss"]) {
      assert.ok(phases.includes(p), `${n}: no ${p}`);
    }
  }
});

for (const name of names) {
  test(`SITL ${name}: no alert in normal flight (hover, full yaw, full-stick manoeuvres, climb, 12 m/s gusty wind)`, () => {
    const results = replay(fixture.recordings[name]);
    let peak = 0;
    for (const r of results.filter((r) => !FAILURE_PHASES.test(r.phase))) {
      assert.deepEqual(r.alerts.map((a) => `${a.alert.level} m${a.alert.motor}: ${a.alert.reason}`), [], `${name} ${r.phase}`);
      peak = Math.max(peak, r.peakScore);
    }
    // The margin, for the record: the lone-score threshold is 0.1 (0.06 on 5+ motors, and the
    // small-loss warning 0.03 on 6+). Exception: the regular pentagon (3 CW, 2 CCW) is not
    // yaw-balanced, and a full yaw input put motor 3 alone at the top (0.13, a "land soon" warning
    // before audit pass 6): on odd motor counts only the corroborated (critical) form counts now.
    const limit = name === "pentagon" ? 0.15 : name === "penta" ? 0.03 : 0.025;
    assert.ok(peak < limit, `${name}: normal-flight lone score peaked at ${peak.toFixed(3)}`);
  });

  // An octa holds on 7 motors without saturating any (SITL: level within 15 deg, no height
  // lost), so the app says "land soon" there; the others saturate or tumble: "land now".
  const octa = name.startsWith("octa");
  // Octaquad (coaxial): the dead motor's partner shares the correction; named after 3.1 s (SITL).
  const totalBoundMs = name === "octaquad" ? 3500 : 2500;
  test(`SITL ${name}: motor 1 at zero thrust is named within ${totalBoundMs / 1000} s, ${octa ? "warning (the octa holds)" : "critical"} (ArduPilot's own message came after ~3 s, or never on the octa)`, () => {
    const results = replay(fixture.recordings[name]);
    const loss = results.find((r) => r.phase === "motor1_total_loss")!;
    const first = loss.alerts[0];
    assert.ok(first, `${name}: no alert after motor 1 failed`);
    assert.equal(first.alert.motor, 1, `${name}: ${first.alert.reason}`);
    assert.equal(first.alert.source, "outputs");
    assert.equal(first.alert.level, octa ? "warning" : "critical");
    assert.equal(first.alert.action, octa ? "land_soon" : "land_now");
    assert.ok(first.atMs <= totalBoundMs, `${name}: first alert after ${first.atMs} ms`);
  });

  // Measured detection floor (audit pass 6). Motor 1 at 75 % thrust on 8-motor frames and the Y6
  // gives a lone score of 0.038-0.054, under loneScoreMany: only the small-loss rule (0.03, held
  // 3 s, warning) names it, 3.9-7.5 s after the loss. The regular pentagon at 75 % leaves no
  // motor alone at the top (score 0.010): not detectable from outputs (ArduPilot said nothing either).
  const smallLoss = ["octa-2", "octax", "octaquad", "y6"].includes(name);
  const undetectable = name === "pentagon";
  test(`SITL ${name}: motor 1 at reduced thrust is ${undetectable ? "below the detection floor (documented)" : "named (warning, or critical once it saturates)"}`, () => {
    const results = replay(fixture.recordings[name]);
    const partial = results.find((r) => r.phase.startsWith("motor1_partial"));
    assert.ok(partial, "no partial-loss phase");
    const first = partial!.alerts[0];
    if (undetectable) {
      assert.equal(first, undefined, `${name}: ${first?.alert.reason}`);
      assert.ok(partial!.peakScore < 0.03, `${name}: peak ${partial!.peakScore}`);
      return;
    }
    assert.ok(first, `${name}: no alert for ${partial!.phase}`);
    assert.equal(first.alert.motor, 1, `${name}: ${first.alert.reason}`);
    if (smallLoss) assert.equal(first.alert.level, "warning");
    assert.ok(first.atMs <= (smallLoss ? 8000 : 3500), `${name}: first alert after ${first.atMs} ms`);
  });
}

const hexa: MotorFrameInfo = { motorCount: 6, motors: [1, 2, 3, 4, 5, 6].map((m) => ({ motor: m, channel: m })), motorLossTolerant: true, pwmMin: 1000, pwmMax: 2000, spinMax: 0.95 };
const quad: MotorFrameInfo = { motorCount: 4, motors: [1, 2, 3, 4].map((m) => ({ motor: m, channel: m })), motorLossTolerant: false, pwmMin: 1000, pwmMax: 2000, spinMax: 0.95 };

function feed(mon: MotorHealthMonitor, from: number, to: number, servo: (t: number) => number[], extra: { roll?: number; pitch?: number; climb?: number } = {}, step = 250) {
  let last;
  for (let t = from; t <= to; t += step) last = mon.update({ t, armed: true, servo: servo(t), ...extra });
  return last!;
}

test("the FRAME-HW SITL case: motor 1 at 1949 us, the others ~1770 us, is critical for motor 1 within 2 s", () => {
  // 10 % above the others: under the old rule's 30 %-above-median gap, so it never fired.
  const mon = new MotorHealthMonitor();
  mon.setFrame(hexa);
  feed(mon, 0, 5000, () => [1590, 1590, 1590, 1590, 1590, 1590]);
  const upd = feed(mon, 5250, 7000, () => [1949, 1765, 1772, 1770, 1768, 1774], { roll: 30 });
  assert.equal(upd.alert?.level, "critical");
  assert.equal(upd.alert?.motor, 1);
  assert.equal(upd.alert?.source, "outputs");
});

test("after ArduPilot's thrust boost (no motor alone at the top) a hexa hanging at 52 deg is still critical", () => {
  // SITL, 3-20 s after motor 1 failed: 0.95 0.44 0.85 0.95 0.95 0.84, roll ~52 deg. A monitor that
  // starts here (e.g. the stream reconnected) sees no lone motor; the attitude rule catches it.
  const mon = new MotorHealthMonitor();
  mon.setFrame(hexa);
  const boosted = () => [1949, 1440, 1850, 1945, 1950, 1840];
  assert.equal(feed(mon, 0, 1000, boosted, { roll: 52 }).alert, null, "not before attitudeLostMs");
  const upd = feed(mon, 1250, 2500, boosted, { roll: 52 });
  assert.equal(upd.alert?.level, "critical");
  assert.equal(upd.alert?.motor, null, "no single motor stands out");
  assert.equal(upd.alert?.action, "land_now");
  // The same outputs level (normal lean): nothing.
  const level = new MotorHealthMonitor();
  level.setFrame(hexa);
  assert.equal(feed(level, 0, 10000, boosted, { roll: 25 }).alert, null);
});

test("full yaw held for 20 s, with the yawing motors at full output, raises nothing on hexa or quad", () => {
  for (const [frame, yaw] of [[hexa, [1945, 1250, 1945, 1250, 1250, 1945]], [quad, [1250, 1250, 1945, 1945]]] as const) {
    const mon = new MotorHealthMonitor();
    mon.setFrame(frame);
    assert.equal(feed(mon, 0, 20000, () => [...yaw]).alert, null, `${frame.motorCount} motors`);
  }
});

test("a quad X manoeuvre that puts one motor alone at full output for 1 s is not a failure", () => {
  const mon = new MotorHealthMonitor();
  mon.setFrame(quad);
  feed(mon, 0, 3000, () => [1590, 1590, 1590, 1590]);
  feed(mon, 3250, 4000, () => [1950, 1400, 1600, 1250], { roll: 30, pitch: -30 });
  assert.equal(feed(mon, 4250, 10000, () => [1590, 1590, 1590, 1590], { roll: 30 }).alert, null);
});

test("noisy outputs (each motor +-60 us at random, every row) in hover and yaw raise nothing", () => {
  let seed = 12345;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648) * 2 - 1;
  const octo: MotorFrameInfo = { ...hexa, motorCount: 8, motors: [1, 2, 3, 4, 5, 6, 7, 8].map((m) => ({ motor: m, channel: m })) };
  for (const frame of [quad, hexa, octo]) {
    const mon = new MotorHealthMonitor();
    mon.setFrame(frame);
    let peak = 0;
    for (let t = 0; t <= 300000; t += 250) {
      const yawing = Math.floor(t / 20000) % 2 === 1;
      const base = Array.from({ length: frame.motorCount }, (_, i) => (yawing ? (i % 2 ? 1300 : 1880) : 1590));
      const upd = mon.update({ t, armed: true, servo: base.map((v) => Math.round(v + 60 * rnd())) });
      assert.equal(upd.alert, null, `${frame.motorCount} motors at ${t} ms`);
      peak = Math.max(peak, mon.debug()!.score);
    }
    // Single rows reach the threshold; the rule needs it held (same motor) for 1.5 s.
    assert.ok(peak < 0.12, `peak ${peak}`);
  }
});

test("a weak motor that is not saturated is a warning (land soon), escalating to critical when it saturates or the vehicle tilts", () => {
  const mon = new MotorHealthMonitor();
  mon.setFrame(hexa);
  feed(mon, 0, 3000, () => [1590, 1590, 1590, 1590, 1590, 1590]);
  // SITL, motor 1 at 50 % thrust: 0.84 0.42 0.66 0.66 0.66 0.66, level.
  const weak = () => [1840, 1420, 1660, 1660, 1660, 1660];
  assert.equal(feed(mon, 3250, 4250, weak).alert, null, "not before loneWarnMs");
  const warn = feed(mon, 4500, 6000, weak);
  assert.equal(warn.alert?.level, "warning");
  assert.equal(warn.alert?.motor, 1);
  assert.equal(warn.alert?.action, "land_soon");
  assert.equal(warn.motors[0].status, "warning");
  const tilted = feed(mon, 6250, 7000, weak, { roll: 42 });
  assert.equal(tilted.alert?.level, "critical", "tilt past corroborateTiltDeg");
  assert.equal(tilted.alert?.motor, 1);
  const mon2 = new MotorHealthMonitor();
  mon2.setFrame(hexa);
  feed(mon2, 0, 3000, weak);
  const sat = feed(mon2, 3250, 5000, () => [1945, 1300, 1700, 1700, 1700, 1700]);
  assert.equal(sat.alert?.level, "critical", "saturated");
});

test("MOT_SPIN_MAX sets where saturation starts", () => {
  const frame = { ...hexa, spinMax: 0.85 };
  const mon = new MotorHealthMonitor();
  mon.setFrame(frame);
  // 0.84 of the range is within 0.03 of MOT_SPIN_MAX 0.85: saturated, so critical.
  const upd = feed(mon, 0, 2500, () => [1840, 1420, 1660, 1660, 1660, 1660]);
  assert.equal(upd.alert?.level, "critical");
});

test("pipeline passes the stream's attitude and climb to the monitor and MOT_SPIN_MAX from the frame row", () => {
  const p = new MotorTelemetryPipeline();
  p.handleRow({ type: "frame", params: { FRAME_CLASS: 2, FRAME_TYPE: 1, MOT_SPIN_MAX: 0.85, SERVO1_FUNCTION: 33, SERVO2_FUNCTION: 34, SERVO3_FUNCTION: 35, SERVO4_FUNCTION: 36, SERVO5_FUNCTION: 37, SERVO6_FUNCTION: 38 } }, 0);
  assert.equal(p.getMonitor().getFrame()?.spinMax, 0.85);
  let last: any = null;
  for (let t = 0; t <= 3000; t += 250) {
    for (const ev of p.handleRow({ type: "motors", armed: true, servo: [1949, 1440, 1850, 1945, 1950, 1840], roll: 50, pitch: 1, climb: -0.6 }, t)) {
      if (ev.type === "motor_alert") last = ev.data.alert;
    }
  }
  assert.equal(last?.level, "critical");
  assert.match(last?.reason ?? "", /tilted 50 deg/);
});

test("ESC telemetry: one ESC silent within its group is a warning; a whole group of four arriving late is not", () => {
  const level = () => [1590, 1590, 1590, 1590, 1590, 1590];
  // ESC 6 stops while ESC 5 (same ESC_TELEMETRY_5_TO_8 message) keeps reporting.
  const mon = new MotorHealthMonitor();
  mon.setFrame(hexa);
  const oneSilent = (t: number) => [0, 1, 2, 3, 4, 5].map((i) => ({ rpm: 0, voltage: 16.8, at: i === 5 ? 0 : t }));
  let upd;
  for (let t = 0; t <= 4000; t += 250) upd = mon.update({ t, armed: true, servo: level(), esc: oneSilent(t) });
  assert.equal(upd!.alert?.source, "esc");
  assert.equal(upd!.alert?.motor, 6);
  assert.equal(upd!.alert?.level, "warning");
  // SITL on an overloaded machine: ESCs 5-6 (the second group) > 2 s old, 1-4 fresh.
  const mon2 = new MotorHealthMonitor();
  mon2.setFrame(hexa);
  const groupLate = (t: number) => [0, 1, 2, 3, 4, 5].map((i) => ({ rpm: 0, voltage: 16.8, at: i >= 4 ? t - 2600 : t }));
  for (let t = 0; t <= 4000; t += 250) upd = mon2.update({ t, armed: true, servo: level(), esc: groupLate(t) });
  assert.equal(upd!.alert, null);
});

const octo8: MotorFrameInfo = { motorCount: 8, motors: [1, 2, 3, 4, 5, 6, 7, 8].map((m) => ({ motor: m, channel: m })), motorLossTolerant: true, pwmMin: 1000, pwmMax: 2000, spinMax: 0.95 };
const penta5: MotorFrameInfo = { motorCount: 5, motors: [1, 2, 3, 4, 5].map((m) => ({ motor: m, channel: m })), motorLossTolerant: false, pwmMin: 1000, pwmMax: 2000, spinMax: 0.95 };

test("small thrust loss on an octa X (SITL, motor 1 at 75 %: lone score 0.038) is a warning after 3 s, never critical", () => {
  const mon = new MotorHealthMonitor();
  mon.setFrame(octo8);
  feed(mon, 0, 3000, () => [1590, 1590, 1590, 1590, 1590, 1590, 1590, 1590]);
  const small = () => [1669, 1590, 1620, 1562, 1621, 1562, 1631, 1630];
  assert.equal(feed(mon, 3250, 5500, small).alert, null, "not before loneWeakWarnMs");
  const upd = feed(mon, 5750, 30000, small, { roll: 5 });
  assert.equal(upd.alert?.level, "warning");
  assert.equal(upd.alert?.motor, 1);
  assert.equal(upd.alert?.action, "land_soon");
  // Cleared once motor 1 is no longer alone at the top.
  assert.equal(feed(mon, 30250, 40000, () => [1590, 1590, 1590, 1590, 1590, 1590, 1590, 1590]).alert, null);
});

test("the same small gap on a quad is not reported (the small-loss rule needs 6+ motors)", () => {
  const mon = new MotorHealthMonitor();
  mon.setFrame(quad);
  assert.equal(feed(mon, 0, 30000, () => [1640, 1590, 1600, 1590]).alert, null);
});

test("regular pentagon, full yaw held (SITL: motor 3 alone at 0.84, lone score 0.13): no warning on an odd motor count", () => {
  const mon = new MotorHealthMonitor();
  mon.setFrame(penta5);
  assert.equal(feed(mon, 0, 20000, () => [1713, 1438, 1841, 1438, 1713], { roll: 10 }).alert, null);
  // ...but a saturated lone motor with the vehicle tilting is still critical.
  const upd = feed(mon, 20250, 23000, () => [1949, 1700, 1738, 1275, 1654], { roll: 42 });
  assert.equal(upd.alert?.level, "critical");
  assert.equal(upd.alert?.motor, 1);
});
