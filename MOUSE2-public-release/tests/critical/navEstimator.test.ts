import test from "node:test";
import assert from "node:assert/strict";
import { NavEstimator, geodeticToLocal, localToGeodetic, GRAVITY_MPS2 as G } from "../../shared/navEstimator";

const near = (a: number, b: number, tol: number, msg = "") => assert.ok(Math.abs(a - b) <= tol, `${msg} ${a} != ${b} ± ${tol}`);
const deg = Math.PI / 180;

test("MATH-D1: local projection is metric and round-trips", () => {
  const o = { lat: 0, lng: 0, alt: null };
  near(geodeticToLocal(o, 0.001, 0).north, 110.574, 0.01, "0.001° lat at the equator");
  near(geodeticToLocal(o, 0, 0.001).east, 111.319, 0.01, "0.001° lng at the equator");
  const o2 = { lat: 36.07, lng: -79.4, alt: 200 };
  const p = geodeticToLocal(o2, 36.08, -79.39);
  const back = localToGeodetic(o2, p.north, p.east);
  near(back.lat, 36.08, 1e-9);
  near(back.lng, -79.39, 1e-9);
  near(geodeticToLocal(o2, 36.07, -79.39).east, 900.4, 1.5, "cos(lat) scaling of east");
});

test("MATH-D2: level and at rest, gravity is removed: no drift", () => {
  const nav = new NavEstimator();
  for (let i = 0; i < 500; i++) nav.predict(0.02, [0, 0, -G], [0, 0, 0]);
  const s = nav.getState();
  near(s.velocity.up, 0, 1e-9, "vertical velocity");
  near(s.position.north, 0, 1e-9);
  near(s.attitude.roll, 0, 1e-9);
});

test("MATH-D2: tilted at rest, attitude converges to the tilt and the accelerometer is rotated", () => {
  const nav = new NavEstimator({ tiltCorrectionPerSec: 2 });
  const theta = 10 * deg;
  const f = [G * Math.sin(theta), 0, -G * Math.cos(theta)]; // nose up 10°, at rest
  for (let i = 0; i < 500; i++) nav.predict(0.02, f, [0, 0, 0]);
  const s = nav.getState();
  near(s.attitude.pitch, theta, 0.01, "pitch from tilt");
  near(s.attitude.roll, 0, 1e-6, "roll");
  // Once the attitude is right, R*f + g = 0: horizontal velocity stays small.
  assert.ok(Math.abs(s.velocity.north) < 1.0, `vN ${s.velocity.north}`);
});

test("MATH-D3: gyro rates integrate into angles (not compared with them)", () => {
  const nav = new NavEstimator({ tiltCorrectionPerSec: 0 });
  for (let i = 0; i < 50; i++) nav.predict(0.02, [0, 0, -G], [0, 0, 0.5]); // 1 s at 0.5 rad/s yaw
  near(nav.getState().attitude.yaw, 0.5, 1e-6);
});

test("MATH-D4: full covariance: prediction couples position and velocity; P stays symmetric", () => {
  const nav = new NavEstimator();
  for (let i = 0; i < 10; i++) nav.predict(0.1, [0, 0, -G], [0, 0, 0]);
  const P = nav.covariance();
  assert.ok(P[0][3] > 0, "position-velocity cross-covariance from F·P·Fᵀ");
  for (let i = 0; i < 6; i++) for (let j = 0; j < 6; j++) near(P[i][j], P[j][i], 1e-9, `P[${i}][${j}]`);
  nav.updateGps(36.07, -79.4, 200, 1);
  const P2 = nav.covariance();
  for (let i = 0; i < 6; i++) assert.ok(P2[i][i] >= 0, "diagonal non-negative");
  assert.ok(P2[0][0] < P[0][0], "GPS reduces horizontal uncertainty");
});

test("MATH-D4: one height reference: GPS AMSL, baro and rangefinder do not mix", () => {
  const nav = new NavEstimator();
  nav.updateGps(36.07, -79.4, 200, 1); // origin: home at 200 m AMSL
  for (let k = 0; k < 50; k++) {
    nav.predict(0.02, [0, 0, -G], [0, 0, 0]);
    nav.updateGps(36.07, -79.4, 210, 1); // 10 m above home
  }
  near(nav.getState().position.up, 10, 1.0, "GPS AMSL converted to height above home");
  nav.updateBaro(1234.5); // arbitrary baro reference: aligned on first sample, no jump
  near(nav.getState().position.up, 10, 1.0, "baro reference aligned");
  nav.updateRangefinder(3);
  const s = nav.getState();
  near(s.heightAboveGround!, 3, 1e-9, "AGL reported separately");
  near(s.position.up, 10, 1.0, "rangefinder not fused into height above home");
});

test("MATH-D1: GPS moves the estimate in metres, not degrees", () => {
  const nav = new NavEstimator();
  nav.updateGps(36.07, -79.4, 200, 1);
  for (let k = 0; k < 100; k++) {
    nav.predict(0.02, [0, 0, -G], [0, 0, 0]);
    nav.updateGps(36.0709, -79.4, 200, 1); // ~100 m north
  }
  near(nav.getState().position.north, 99.9, 3, "≈100 m north");
  assert.equal(nav.getState().origin!.lat, 36.07);
});

test("invalid input is rejected or ignored, never poisons the state", () => {
  const nav = new NavEstimator();
  assert.throws(() => nav.predict(0, [0, 0, -G], [0, 0, 0]));
  assert.throws(() => nav.predict(0.02, [NaN, 0, -G], [0, 0, 0]));
  nav.updateGps(NaN, 0, 0, 1);
  nav.updateGps(0, 0, 0, 1);
  nav.updateHeightAboveHome(NaN);
  const s = nav.getState();
  assert.equal(s.origin, null);
  assert.ok(Object.values(s.position).every(Number.isFinite));
});
