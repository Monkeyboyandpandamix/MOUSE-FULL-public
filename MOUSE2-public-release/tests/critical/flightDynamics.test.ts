/**
 * Mathematical regression tests for server/flightDynamics.ts.
 * Reference values are computed by hand in MATHEMATICAL_VALIDATION.md.
 * These validate the advisory model only; they say nothing about flight stability.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { FlightDynamicsEngine, FRAME_GEOMETRIES, wrapPi } from "../../server/flightDynamics";

const G = 9.80665;
const near = (a: number, b: number, tol = 1e-3, msg = "") => assert.ok(Math.abs(a - b) <= tol, `${msg} ${a} != ${b} ± ${tol}`);
const level = { roll: 0, pitch: 0, yaw: 0 };
const calm = { windSpeed: { x: 0, y: 0, z: 0 }, windGusts: 0, turbulenceIntensity: 0, rainIntensity: 0 } as any;

function engine() {
  const e = new FlightDynamicsEngine();
  e.updateEnvironment(calm);
  return e;
}

test("wrapPi wraps to [-pi, pi)", () => {
  near(wrapPi(3.13 - -3.13), 6.26 - 2 * Math.PI, 1e-12);
  near(wrapPi(0), 0, 1e-12);
  near(wrapPi(Math.PI), -Math.PI, 1e-12);
  near(wrapPi(-Math.PI), -Math.PI, 1e-12);
  near(wrapPi(7 * Math.PI), -Math.PI, 1e-9);
  for (let a = -20; a <= 20; a += 0.37) {
    const w = wrapPi(a);
    assert.ok(w >= -Math.PI && w < Math.PI);
    near(Math.cos(w), Math.cos(a), 1e-9);
    near(Math.sin(w), Math.sin(a), 1e-9);
  }
});

test("MATH-D7: payload weight is counted once and CG offset adds no net force", () => {
  const e = engine();
  e.updatePayload({ mass: 1, cgOffset: { x: 0.1, y: 0, z: 0 }, releaseProgress: 0 } as any);
  const out = e.computeStabilization(20, level);
  near(out.dynamicsModel.netForce.z, -(2.5 + 1) * G, 1e-6, "netForce.z");
  near(out.dynamicsModel.netForce.x, 0, 1e-9, "netForce.x");
});

test("MATH-D8: payload torque sign is r x F for a z-up force frame", () => {
  const e = engine();
  e.updatePayload({ mass: 1, cgOffset: { x: 0, y: 0.1, z: 0 }, releaseProgress: 0 } as any);
  near(e.computeStabilization(20, level).dynamicsModel.netTorque.x, -0.980665, 1e-6);
  const e2 = engine();
  e2.updatePayload({ mass: 1, cgOffset: { x: 0.1, y: 0, z: 0 }, releaseProgress: 0 } as any);
  near(e2.computeStabilization(20, level).dynamicsModel.netTorque.y, 0.980665, 1e-6);
});

test("MATH-D11: shaft power k_q * omega^3 in watts", () => {
  const e = engine();
  e.updateMotorRpms([5000, 5000, 5000, 5000]);
  const out = e.computeStabilization(20, level);
  const omega = (5000 * 2 * Math.PI) / 60;
  near(out.dynamicsModel.totalThrust, 4 * 1e-5 * omega * omega, 1e-6, "thrust");
  near(out.dynamicsModel.powerConsumption, 4 * 1e-7 * omega ** 3, 1e-6, "power");
  near(out.dynamicsModel.powerConsumption, 57.4190, 1e-3);
});

test("MATH-D12: wind compensation is quadratic drag 1/2 rho Cd A w|w|", () => {
  const e = new FlightDynamicsEngine();
  e.updateEnvironment({ ...calm, windSpeed: { x: 10, y: -5, z: 0 } });
  const out = e.computeStabilization(20, level);
  const q = 0.5 * 1.225 * 0.04 * 0.47;
  near(out.windCompensation.x, -q * 100, 1e-6);
  near(out.windCompensation.y, q * 25, 1e-6, "sign follows wind direction");
});

test("MATH-D13: camera ground distance = slant * cos(roll) cos(pitch)", () => {
  // Reference: H_obj = 1 m, f = 1000 px, h = 100 px -> slant 10 m; at pitch 30° AGL = 8.660 m.
  const features = { avgSize: 100, count: 50, frameW: 1920, frameH: 1080, focalPx: 1000, knownObjPx: 100, knownObjReal: 1 };
  const e0 = engine();
  near(e0.computeStabilization(20, level, features).estimatedGroundDistance, 10, 1e-6, "level");
  const e = engine();
  e.updateSensors({ imu: { accelX: 0, accelY: 0, accelZ: 0, gyroX: 0, gyroY: 0, gyroZ: 0, magX: 0, magY: 0, magZ: 0, temperature: 20 } } as any, 0.05);
  // Force the attitude estimate to 30° pitch via the engine's Kalman state for a controlled reference.
  (e as any).kalman.nav.updateAttitude(0, Math.PI / 6, 0, 1);
  const d = e.computeStabilization(20, level, features).estimatedGroundDistance;
  near(d, 10 * Math.cos(Math.PI / 6), 1e-3, "tilted");
});

test("MATH-D5/D6: invalid dt and partial IMU frames are rejected, state stays finite", () => {
  const e = engine();
  const imu = { accelX: 0, accelY: 0, accelZ: 0, gyroX: 0, gyroY: 0, gyroZ: 0, magX: 0, magY: 0, magZ: 0, temperature: 20 };
  for (const dt of [-150, 0, NaN, Infinity, 5]) {
    assert.throws(() => e.updateSensors({ imu } as any, dt), RangeError, `dt=${dt}`);
  }
  assert.throws(() => e.updateSensors({ imu: { accelX: 0 } } as any, 0.05), RangeError);
  e.updateSensors({ imu } as any, 0.05);
  const k = e.computeStabilization(20, level).kalmanState;
  assert.ok(Number.isFinite(k.velocityUncertainty));
  assert.ok(Number.isFinite(k.positionUncertainty));
});

test("MATH-D6: air density from ideal gas law; incomplete barometer frame does not produce NaN", () => {
  const e = engine();
  e.updateSensors({ barometer: { pressure: 1013.25, temperature: 15, altitude: 0 } } as any, 0.05);
  near(e.getStatus().environment.airDensity, 1.2250, 1e-4, "ISA sea level");
  const e2 = engine();
  e2.updateSensors({ barometer: { pressure: 1013.25, altitude: 0 } } as any, 0.05);
  const out = e2.computeStabilization(20, level);
  assert.ok(Number.isFinite(e2.getStatus().environment.airDensity));
  assert.ok(Number.isFinite(out.windCompensation.x));
});

test("MATH-D14: yaw correction uses the wrapped (shortest) error", () => {
  const e = engine();
  (e as any).kalman.nav.updateAttitude(0, 0, -3.13, 1);
  const out = e.computeStabilization(20, { roll: 0, pitch: 0, yaw: 3.13 });
  assert.ok(out.attitudeCorrections.yaw < 0, `expected small negative yaw correction, got ${out.attitudeCorrections.yaw}`);
});

test("MATH-D9: thrust tilt follows the ZYX rotation (yaw 0)", () => {
  const e = engine();
  e.updateMotorRpms([5000, 5000, 5000, 5000]);
  const phi = Math.PI / 4, theta = Math.PI / 4;
  (e as any).vehicleState.attitude = { roll: phi, pitch: theta, yaw: 0 };
  const out = e.computeStabilization(20, level);
  const T = out.dynamicsModel.totalThrust;
  near(out.dynamicsModel.netForce.x, T * Math.sin(theta) * Math.cos(phi), 1e-3, "x");
  near(out.dynamicsModel.netForce.y, -T * Math.sin(phi), 1e-3, "y");
});

test("FRAME_GEOMETRIES: every frame has consistent array lengths", () => {
  for (const [name, g] of Object.entries(FRAME_GEOMETRIES)) {
    const n = (g as any).motorCount ?? (g as any).motorAngles.length;
    for (const key of ["motorAngles", "rollFactors", "pitchFactors", "yawFactors"]) {
      assert.equal((g as any)[key].length, n, `${name}.${key}`);
    }
  }
});

// ---------- MATH-D16 / D10 ----------
import { frameGeometryFor } from "../../server/flightDynamics";

test("MATH-D16: every frame follows roll = sin(angle), pitch = cos(angle) (signs)", () => {
  const sgn = (v: number) => (Math.abs(v) < 1e-3 ? 0 : Math.sign(v));
  for (const [name, g] of Object.entries(FRAME_GEOMETRIES)) {
    g.motorAngles.forEach((a, i) => {
      const r = (a * Math.PI) / 180;
      assert.equal(sgn(g.rollFactors[i]), sgn(Math.sin(r)), `${name} roll[${i}]`);
      assert.equal(sgn(g.pitchFactors[i]), sgn(Math.cos(r)), `${name} pitch[${i}]`);
    });
  }
});

test("MATH-D10: torques use the configured frame, and equal RPM gives no roll/pitch torque", () => {
  assert.equal(frameGeometryFor({ motorCount: 6 })!.frameType, "hex_x");
  assert.equal(frameGeometryFor({ motorCount: 4, frameType: "quad_plus" })!.frameType, "quad_plus");
  assert.equal(frameGeometryFor({ motorCount: 5 })!.frameType, "penta");
  assert.equal(frameGeometryFor({ motorCount: 7 }), undefined);
  const e = engine();
  const dyn = (e as any).dynamics ?? (e as any).quadDynamics ?? Object.values(e as any).find((v: any) => v && typeof v.computeTorques === "function");
  const quadX = FRAME_GEOMETRIES.quad_x;
  const even = dyn.computeTorques([5000, 5000, 5000, 5000], quadX);
  near(even.x, 0, 1e-9, "roll");
  near(even.y, 0, 1e-9, "pitch");
  // Speeding up the right-hand motors (45° and 135°) gives +roll, the front ones (45°, 315°) +pitch.
  assert.ok(dyn.computeTorques([6000, 6000, 5000, 5000], quadX).x > 0);
  assert.ok(dyn.computeTorques([6000, 5000, 5000, 6000], quadX).y > 0);
  // The plus-frame fallback agrees with the quad_plus table.
  const rpm = [5200, 6100, 4800, 5500];
  const table = dyn.computeTorques(rpm, FRAME_GEOMETRIES.quad_plus);
  const fallback = dyn.computeTorques(rpm);
  near(table.x, fallback.x, 1e-9, "x");
  near(table.y, fallback.y, 1e-9, "y");
});

// ---------- MATH-D17 ----------

test("MATH-D17: training target excludes thrust and gravity", () => {
  const e = engine();
  e.updateMotorRpms([5000, 5000, 5000, 5000]);
  const snap = e.computeStabilization(20, level).dynamicsModel as any;
  near(snap.disturbanceForce.z, 0, 1e-9, "no gravity/thrust in the disturbance at rest");
  assert.ok(Math.abs(snap.netForce.z) > 1, "netForce still carries thrust - weight");
});

test("MATH-D17: backprop reduces loss on a fixed sample and the loss is reported", () => {
  const e = engine();
  const ml = (e as any).mlPredictor;
  const input = Array.from({ length: 20 }, (_, i) => Math.sin(i));
  const target = [0.5, -0.3, 0.2, 0.1, -0.1, 0.05];
  for (let i = 0; i < 40; i++) ml.addTrainingSample(input, target);
  const first = ml.trainStep().loss;
  let last = first;
  for (let i = 0; i < 200; i++) last = ml.trainStep().loss;
  assert.ok(last < first, `loss ${first} -> ${last}`);
  // The engine records the last loss from its own training ticks.
  for (let i = 0; i < 400; i++) e.computeStabilization(20, level);
  assert.notEqual(e.getLastTrainingLoss?.() ?? (e as any).lastTrainingLoss, -1);
});

test("engine state accepts only known, finite fields from requests", () => {
  const e = new FlightDynamicsEngine();
  const before = JSON.stringify(e.getQuadParams());
  assert.throws(() => e.setQuadParams({ mass: "heavy" } as any), RangeError);
  assert.throws(() => e.setQuadParams({ mass: -1 } as any), RangeError);
  assert.throws(() => e.setQuadParams({ motorCount: 4.5 } as any), RangeError);
  assert.throws(() => e.setQuadParams({ frameType: "triangle" } as any), RangeError);
  assert.throws(() => e.setQuadParams({ evil: 1 } as any), RangeError);
  assert.throws(() => e.setQuadParams({ mass: 2, armLength: NaN } as any), RangeError);
  assert.equal(JSON.stringify(e.getQuadParams()), before, "a refused update must change nothing");
  e.setQuadParams({ mass: 2.5, frameType: "hex_x" } as any);
  assert.equal(e.getQuadParams().mass, 2.5);

  const polluted = JSON.parse('{"__proto__": {"polluted": true}}');
  assert.throws(() => e.updateEnvironment(polluted), RangeError);
  assert.equal(({} as any).polluted, undefined);
  assert.throws(() => e.updateEnvironment({ windSpeed: { x: "gale" } } as any), RangeError);
  assert.throws(() => e.updateEnvironment({ airDensity: 0 } as any), RangeError);
  e.updateEnvironment({ windSpeed: { x: 3, y: 0, z: 0 } } as any);
  assert.throws(() => e.updatePayload({ releaseProgress: 2 } as any), RangeError);
  assert.throws(() => e.updatePayload({ isReleasing: "yes" } as any), RangeError);
  assert.throws(() => e.updateMotorRpms([5000, "fast"] as any), RangeError);

  const out = e.computeStabilization(10, { roll: 0, pitch: 0, yaw: 0 });
  assert.ok(out.thrustCorrections.every(Number.isFinite));
});

// ---------- 3-8 motor frames (motor count from the frame, not a fixed 4) ----------

test("motor RPM state is sized to the frame (was always 4)", () => {
  for (const n of [3, 4, 5, 6, 8]) {
    const e = new FlightDynamicsEngine({ motorCount: n });
    e.updateEnvironment(calm);
    assert.equal(e.computeStabilization(20, level).thrustCorrections.length, n, `${n} motors`);
  }
});

test("mixing uses every motor of the frame: a roll correction splits 3, 5, 6 and 8 motors by side", () => {
  for (const n of [3, 5, 6, 8]) {
    const e = new FlightDynamicsEngine({ motorCount: n });
    e.updateEnvironment(calm);
    e.updateMotorRpms(new Array(n).fill(5000));
    const geom = frameGeometryFor({ motorCount: n })!;
    const out = e.computeStabilization(20, { roll: 10, pitch: 0, yaw: 0 });
    const c = out.thrustCorrections;
    if (c.some((v: number) => Math.abs(v) >= 20)) continue; // clamped: the mix is not visible
    // Every motor must follow common + a*roll_i + b*pitch_i with the frame's factors
    // (the old rule left motors 5-8 at the common value and mixed a tri as a quad).
    const rmax = Math.max(...geom.rollFactors.map(Math.abs));
    const pmax = Math.max(...geom.pitchFactors.map(Math.abs));
    const roll = out.attitudeCorrections.roll - (out.payloadCompensation?.roll ?? 0);
    const k = (i: number) => c[i] - 0.5 * roll * (geom.rollFactors[i] / rmax);
    // After removing the roll part, what is left is common + pitch part: equal for motors with equal pitch factor.
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) {
        if (Math.abs(geom.pitchFactors[i] - geom.pitchFactors[j]) < 1e-9) near(k(i), k(j), 5e-3, `${n} motors: ${i} vs ${j}`);
      }
    }
    assert.ok(pmax > 0 && Math.abs(roll) > 1e-6, `${n}: no roll correction to check`);
  }
});

test("torque fallback for a frame with no table keeps every motor (was padded/truncated to 4)", () => {
  const e = engine();
  const dyn = (e as any).dynamics;
  const even = dyn.computeTorques([5000, 5000, 5000, 5000, 5000, 5000, 5000]);
  near(even.x, 0, 1e-9, "7 equal motors: no roll");
  near(even.y, 0, 1e-9, "7 equal motors: no pitch");
  // Speeding up motor 5 of 7 (beyond the old 4) must change the torque.
  assert.notEqual(dyn.computeTorques([5000, 5000, 5000, 5000, 7000, 5000, 5000]).x, 0);
});

test("setParams on one engine does not change the defaults of the next (shared default object)", () => {
  const a = new FlightDynamicsEngine();
  (a as any).dynamics.setParams({ frameType: "quad_plus", mass: 9 });
  const b = new FlightDynamicsEngine();
  const p = (b as any).dynamics.getParams();
  assert.equal(p.frameType, undefined);
  assert.equal(p.mass, 2.5);
  // A frame type that disagrees with the motor count is ignored.
  assert.equal(frameGeometryFor({ motorCount: 8, frameType: "quad_plus" })!.frameType, "octo_x");
});
