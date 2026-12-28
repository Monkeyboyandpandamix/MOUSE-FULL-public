/**
 * MATH-D1..D4: navigation estimator shared by the server flight-dynamics model
 * and the browser stabilization engine. It replaces two copies of a filter that
 * fused GPS degrees into a metre state, integrated raw accelerometer readings
 * without removing gravity or rotating to the world frame, compared
 * accelerometer readings with velocity and gyro rates with angles, used a
 * diagonal-only covariance with no F·P·Fᵀ, and mixed AMSL, barometric and
 * above-ground altitude in one state.
 *
 * What it is:
 *  - Position/velocity: a linear Kalman filter in a local North-East-Down frame
 *    around a home origin (the first GPS fix). State [pN pE pD vN vE vD],
 *    full 6×6 covariance, constant-acceleration process noise, Joseph-form update.
 *    The accelerometer is a control input: body specific force (FRD, m/s²; reads
 *    (0, 0, -g) level at rest, as ArduPilot RAW_IMU does) rotated to NED with the
 *    current attitude, plus gravity.
 *  - Attitude: a complementary filter (gyro integration of the Euler-rate
 *    kinematics, corrected toward the accelerometer tilt when the vehicle is not
 *    accelerating), optionally corrected by an external attitude (the flight
 *    controller's). Yaw is gyro-only unless an external attitude is given.
 *  - Height: one reference only, height above home (positive up). GPS AMSL
 *    altitude is converted with the origin altitude; barometric altitude is
 *    aligned to the estimate on its first sample. A rangefinder measures height
 *    above ground, which is reported separately and never fused into the
 *    height-above-home state.
 *
 * It is an advisory estimator for display and the advisory models; the flight
 * controller's EKF3 remains the source of truth and should be preferred
 * whenever its estimates are available.
 */

export const GRAVITY_MPS2 = 9.80665;
const WGS84_A = 6378137.0;
const WGS84_E2 = 6.69437999014e-3;

export interface GeoOrigin {
  lat: number;
  lng: number;
  /** AMSL metres of the origin, when known (from GPS). */
  alt: number | null;
}

/** Local tangent-plane projection (accurate to well under 0.1% within ~10 km). */
export function geodeticToLocal(origin: GeoOrigin, lat: number, lng: number): { north: number; east: number } {
  const lat0 = (origin.lat * Math.PI) / 180;
  const s = Math.sin(lat0);
  const denom = Math.sqrt(1 - WGS84_E2 * s * s);
  const rMeridian = (WGS84_A * (1 - WGS84_E2)) / (denom * denom * denom);
  const rNormal = WGS84_A / denom;
  return {
    north: ((lat - origin.lat) * Math.PI) / 180 * rMeridian,
    east: ((lng - origin.lng) * Math.PI) / 180 * rNormal * Math.cos(lat0),
  };
}

export function localToGeodetic(origin: GeoOrigin, north: number, east: number): { lat: number; lng: number } {
  const lat0 = (origin.lat * Math.PI) / 180;
  const s = Math.sin(lat0);
  const denom = Math.sqrt(1 - WGS84_E2 * s * s);
  const rMeridian = (WGS84_A * (1 - WGS84_E2)) / (denom * denom * denom);
  const rNormal = WGS84_A / denom;
  return {
    lat: origin.lat + ((north / rMeridian) * 180) / Math.PI,
    lng: origin.lng + ((east / (rNormal * Math.cos(lat0))) * 180) / Math.PI,
  };
}

export interface NavEstimate {
  /** Local frame relative to `origin`: north, east (m), up = height above home (m). */
  position: { north: number; east: number; up: number };
  velocity: { north: number; east: number; up: number };
  attitude: { roll: number; pitch: number; yaw: number };
  origin: GeoOrigin | null;
  /** Height above ground from the rangefinder (tilt-corrected), when available. */
  heightAboveGround: number | null;
  /** 1-sigma, metres / metres per second / radians. */
  positionUncertainty: number;
  velocityUncertainty: number;
  attitudeUncertainty: number;
}

type Mat = number[][];
const zeros = (r: number, c: number): Mat => Array.from({ length: r }, () => new Array(c).fill(0));
const eye = (n: number, s = 1): Mat => Array.from({ length: n }, (_, i) => Array.from({ length: n }, (_, j) => (i === j ? s : 0)));
function mul(a: Mat, b: Mat): Mat {
  const out = zeros(a.length, b[0].length);
  for (let i = 0; i < a.length; i++) for (let k = 0; k < b.length; k++) {
    const aik = a[i][k];
    if (aik === 0) continue;
    for (let j = 0; j < b[0].length; j++) out[i][j] += aik * b[k][j];
  }
  return out;
}
const tr = (a: Mat): Mat => a[0].map((_, j) => a.map((row) => row[j]));
const add = (a: Mat, b: Mat): Mat => a.map((row, i) => row.map((v, j) => v + b[i][j]));
const sub = (a: Mat, b: Mat): Mat => a.map((row, i) => row.map((v, j) => v - b[i][j]));
function inv(m: Mat): Mat {
  const n = m.length;
  const a = m.map((row, i) => [...row, ...eye(n)[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(a[r][c]) > Math.abs(a[p][c])) p = r;
    if (Math.abs(a[p][c]) < 1e-12) throw new RangeError("singular innovation covariance");
    [a[c], a[p]] = [a[p], a[c]];
    const d = a[c][c];
    for (let j = 0; j < 2 * n; j++) a[c][j] /= d;
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = a[r][c];
      if (f !== 0) for (let j = 0; j < 2 * n; j++) a[r][j] -= f * a[c][j];
    }
  }
  return a.map((row) => row.slice(n));
}
const wrapPi = (a: number) => {
  const t = (a + Math.PI) % (2 * Math.PI);
  return (t < 0 ? t + 2 * Math.PI : t) - Math.PI;
};

export interface NavEstimatorOptions {
  /** Process noise: white acceleration density (m/s²). */
  accelNoise?: number;
  /** Complementary-filter weight given to the accelerometer tilt per second. */
  tiltCorrectionPerSec?: number;
}

export class NavEstimator {
  private x: number[] = new Array(6).fill(0); // pN pE pD vN vE vD
  private P: Mat = eye(6, 1);
  private att = { roll: 0, pitch: 0, yaw: 0 };
  private attVar = 0.1;
  private origin: GeoOrigin | null = null;
  private baroOffset: number | null = null;
  private agl: number | null = null;
  private readonly accelNoise: number;
  private readonly tiltGain: number;

  constructor(opts: NavEstimatorOptions = {}) {
    this.accelNoise = opts.accelNoise ?? 0.5;
    this.tiltGain = opts.tiltCorrectionPerSec ?? 1.0;
    this.P = eye(6, 1);
    for (let i = 0; i < 3; i++) this.P[i][i] = 100; // unknown position until a fix
  }

  reset(): void {
    this.x = new Array(6).fill(0);
    this.P = eye(6, 1);
    for (let i = 0; i < 3; i++) this.P[i][i] = 100;
    this.att = { roll: 0, pitch: 0, yaw: 0 };
    this.attVar = 0.1;
    this.origin = null;
    this.baroOffset = null;
    this.agl = null;
  }

  /** Body-to-NED rotation (ZYX yaw-pitch-roll). */
  private rotation(): Mat {
    const { roll: f, pitch: t, yaw: p } = this.att;
    const cf = Math.cos(f), sf = Math.sin(f), ct = Math.cos(t), st = Math.sin(t), cp = Math.cos(p), sp = Math.sin(p);
    return [
      [ct * cp, sf * st * cp - cf * sp, cf * st * cp + sf * sp],
      [ct * sp, sf * st * sp + cf * cp, cf * st * sp - sf * cp],
      [-st, sf * ct, cf * ct],
    ];
  }

  /**
   * Propagate with one IMU sample.
   * @param accel body specific force [x fwd, y right, z down] in m/s² (≈ (0,0,-g) level at rest)
   * @param gyro body rates [p, q, r] in rad/s
   */
  predict(dt: number, accel: number[], gyro: number[]): void {
    if (!(dt > 0 && dt <= 1) || ![...accel, ...gyro].every(Number.isFinite)) {
      throw new RangeError("predict needs dt in (0, 1] s and finite accel/gyro");
    }
    // --- attitude: Euler-rate kinematics ---
    const [p, q, r] = gyro;
    const { roll, pitch } = this.att;
    const cosT = Math.max(Math.cos(pitch), 1e-3);
    this.att.roll = wrapPi(roll + (p + (q * Math.sin(roll) + r * Math.cos(roll)) * Math.tan(pitch)) * dt);
    this.att.pitch = Math.max(-Math.PI / 2 + 1e-3, Math.min(Math.PI / 2 - 1e-3, pitch + (q * Math.cos(roll) - r * Math.sin(roll)) * dt));
    this.att.yaw = wrapPi(this.att.yaw + ((q * Math.sin(roll) + r * Math.cos(roll)) / cosT) * dt);
    this.attVar += 1e-4 * dt;
    // Tilt correction from gravity, only when the specific force is close to 1 g.
    const [ax, ay, az] = accel;
    const fNorm = Math.hypot(ax, ay, az);
    if (Math.abs(fNorm - GRAVITY_MPS2) < 0.1 * GRAVITY_MPS2) {
      const rollAcc = Math.atan2(-ay, -az);
      const pitchAcc = Math.atan2(ax, Math.hypot(ay, az));
      const k = Math.min(1, this.tiltGain * dt);
      this.att.roll = wrapPi(this.att.roll + k * wrapPi(rollAcc - this.att.roll));
      this.att.pitch += k * (pitchAcc - this.att.pitch);
      this.attVar *= 1 - k;
    }

    // --- translational: a_ned = R * f + g ---
    const R = this.rotation();
    const a = [0, 1, 2].map((i) => R[i][0] * ax + R[i][1] * ay + R[i][2] * az);
    a[2] += GRAVITY_MPS2;
    for (let i = 0; i < 3; i++) {
      this.x[i] += this.x[3 + i] * dt + 0.5 * a[i] * dt * dt;
      this.x[3 + i] += a[i] * dt;
    }
    const F = eye(6);
    for (let i = 0; i < 3; i++) F[i][3 + i] = dt;
    const q2 = this.accelNoise * this.accelNoise;
    const Q = zeros(6, 6);
    for (let i = 0; i < 3; i++) {
      Q[i][i] = (q2 * dt ** 4) / 4;
      Q[i][3 + i] = Q[3 + i][i] = (q2 * dt ** 3) / 2;
      Q[3 + i][3 + i] = q2 * dt * dt;
    }
    this.P = add(mul(mul(F, this.P), tr(F)), Q);
  }

  /** Kalman update for z = H x + v, v ~ N(0, Rm). Joseph form keeps P symmetric PSD. */
  private update(H: Mat, z: number[], Rm: Mat): void {
    const y = z.map((zi, i) => zi - H[i].reduce((s, h, j) => s + h * this.x[j], 0));
    const S = add(mul(mul(H, this.P), tr(H)), Rm);
    const K = mul(mul(this.P, tr(H)), inv(S));
    for (let i = 0; i < 6; i++) this.x[i] += K[i].reduce((s, k, j) => s + k * y[j], 0);
    const IKH = sub(eye(6), mul(K, H));
    this.P = add(mul(mul(IKH, this.P), tr(IKH)), mul(mul(K, Rm), tr(K)));
  }

  private ensureOrigin(lat: number, lng: number, altAmsl: number | null): void {
    if (this.origin) return;
    this.origin = { lat, lng, alt: altAmsl };
    // The vehicle is at home when the origin is taken.
    this.x[0] = this.x[1] = 0;
    if (altAmsl != null) this.x[2] = 0;
  }

  /** GPS fix. `altAmsl` may be null for horizontal-only updates. `hdop` scales a 2.5 m base sigma. */
  updateGps(lat: number, lng: number, altAmsl: number | null, hdop = 1): void {
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return;
    if (lat === 0 && lng === 0) return;
    const alt = altAmsl != null && Number.isFinite(altAmsl) ? altAmsl : null;
    this.ensureOrigin(lat, lng, alt);
    const { north, east } = geodeticToLocal(this.origin!, lat, lng);
    const sigmaH = 2.5 * Math.max(1, Number.isFinite(hdop) ? hdop : 1);
    if (alt != null && this.origin!.alt != null) {
      const H = [[1, 0, 0, 0, 0, 0], [0, 1, 0, 0, 0, 0], [0, 0, 1, 0, 0, 0]];
      const sigmaV = sigmaH * 1.5;
      this.update(H, [north, east, -(alt - this.origin!.alt)], [[sigmaH ** 2, 0, 0], [0, sigmaH ** 2, 0], [0, 0, sigmaV ** 2]]);
    } else {
      const H = [[1, 0, 0, 0, 0, 0], [0, 1, 0, 0, 0, 0]];
      this.update(H, [north, east], [[sigmaH ** 2, 0], [0, sigmaH ** 2]]);
    }
  }

  /** Height above home (m, up), e.g. the flight controller's relative altitude. */
  updateHeightAboveHome(height: number, sigma = 0.7): void {
    if (!Number.isFinite(height)) return;
    this.update([[0, 0, 1, 0, 0, 0]], [-height], [[sigma * sigma]]);
  }

  /** Barometric altitude in its own reference; aligned to the estimate on the first sample. */
  updateBaro(baroAltitude: number, sigma = 0.7): void {
    if (!Number.isFinite(baroAltitude)) return;
    if (this.baroOffset == null) this.baroOffset = baroAltitude - -this.x[2];
    this.updateHeightAboveHome(baroAltitude - this.baroOffset, sigma);
  }

  /** Rangefinder slant distance; stored as tilt-corrected height above ground (not fused). */
  updateRangefinder(distance: number): void {
    if (!Number.isFinite(distance) || distance <= 0) return;
    this.agl = distance * Math.cos(this.att.roll) * Math.cos(this.att.pitch);
  }

  /** External attitude (radians), e.g. the flight controller's ATTITUDE message. */
  updateAttitude(roll: number, pitch: number, yaw: number, weight = 0.5): void {
    if (![roll, pitch, yaw].every(Number.isFinite)) return;
    const w = Math.max(0, Math.min(1, weight));
    this.att.roll = wrapPi(this.att.roll + w * wrapPi(roll - this.att.roll));
    this.att.pitch += w * (pitch - this.att.pitch);
    this.att.yaw = wrapPi(this.att.yaw + w * wrapPi(yaw - this.att.yaw));
    this.attVar *= 1 - w;
  }

  getState(): NavEstimate {
    const P = this.P;
    return {
      position: { north: this.x[0], east: this.x[1], up: -this.x[2] },
      velocity: { north: this.x[3], east: this.x[4], up: -this.x[5] },
      attitude: { ...this.att },
      origin: this.origin ? { ...this.origin } : null,
      heightAboveGround: this.agl,
      positionUncertainty: Math.sqrt(Math.max(0, P[0][0] + P[1][1] + P[2][2])),
      velocityUncertainty: Math.sqrt(Math.max(0, P[3][3] + P[4][4] + P[5][5])),
      attitudeUncertainty: Math.sqrt(Math.max(0, 3 * this.attVar)),
    };
  }

  /** Covariance copy, for tests and diagnostics. */
  covariance(): number[][] {
    return this.P.map((row) => [...row]);
  }
}
