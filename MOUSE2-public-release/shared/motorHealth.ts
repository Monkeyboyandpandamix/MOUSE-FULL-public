/**
 * Motor-loss and saturation detection from what the flight controller reports:
 * motor output PWM (SERVO_OUTPUT_RAW), ESC telemetry when the ESCs send it, and
 * ArduPilot's own STATUSTEXT warnings. Pure (no I/O); the server feeds it from
 * the telemetry stream (server/services/telemetryStream.ts).
 *
 * The flight controller already compensates for a weak motor; what it cannot do
 * is tell the operator in plain words. This module only produces alerts: it
 * never commands the vehicle. A quad or tri cannot hold attitude with a motor
 * out, so the recommendation there is an immediate LAND that the operator
 * confirms with one click. On 6+ motor frames ArduPilot keeps flying on the
 * remaining motors, but may lose a lot of height doing so (SITL: a hexa X fell
 * from 10 m to ~0.1 m), so the recommendation is the same immediate LAND.
 *
 * Signals, strongest first:
 * - ArduPilot "Potential Thrust Loss (N)" (crash_check.cpp, 1 s level descent at
 *   >90 % throttle) and the Lua motor_lost example's "Motors: lost motor N".
 * - ESC telemetry: a motor commanded well above idle whose ESC reports ~0 RPM.
 * - Outputs: one motor driven well above every other motor, sustained (the
 *   "lone motor" rule below). When a motor loses thrust the attitude
 *   controller holds a steady roll/pitch/yaw correction toward it, and the
 *   mixer turns that into one motor high (often saturated) and the one
 *   opposite low (ArduPilot's own check_for_failed_motor looks at the same
 *   imbalance, on 6+ motors only).
 *
 * Why "above every other motor" and not "above the others' median" (the rule
 * before FRAME-HW): in ArduCopter SITL a full yaw input puts all motors of one
 * spin direction ~0.4 (of the PWM range) above the median of the rest on
 * every frame, for as long as the stick is held, while the gap between the
 * highest and second-highest motor stays tiny. Roll, pitch, climb and
 * combined manoeuvres move motors in pairs or groups too. A motor at reduced
 * or zero thrust gives a steady lone gap many times larger. The evidence is in
 * tests/sitl/README.md ("Motor-loss detection") and the fixtures in
 * tests/critical/fixtures/motor_outputs_sitl.json.
 */

export type MotorStatus = "ok" | "warning" | "error" | "unknown";
export type AlertLevel = "warning" | "critical";

export interface MotorFrameInfo {
  motorCount: number;
  /** Motor number -> output channel (1-based) that drives it. */
  motors: Array<{ motor: number; channel: number | null }>;
  motorLossTolerant: boolean;
  pwmMin: number;
  pwmMax: number;
  /** MOT_SPIN_MAX: the normalised output ArduPilot never exceeds (default 0.95). */
  spinMax?: number;
}

export interface EscReading {
  rpm: number | null;
  temp?: number | null;
  current?: number | null;
  voltage?: number | null;
  /** Wall-clock ms when this ESC reading arrived. */
  at: number;
}

export interface MotorSample {
  /** Wall-clock ms. */
  t: number;
  armed: boolean;
  /** Output PWM per output channel: index 0 = channel 1. 0/null = not driven. */
  servo: Array<number | null>;
  /** ESC telemetry per ESC index: index 0 = output channel 1 (ArduPilot indexes ESC telemetry by output). */
  esc?: Array<EscReading | null>;
  /** Attitude (deg) and climb rate (m/s, up +) when the stream has them: corroboration only. */
  roll?: number | null;
  pitch?: number | null;
  climb?: number | null;
}

export interface MotorAlert {
  level: AlertLevel;
  motor: number | null;
  source: "autopilot" | "esc" | "outputs";
  reason: string;
  recommendation: string;
  /** "land_now" is offered as the one-click action; "land_soon" and "inspect" are advice only. */
  action: "land_now" | "land_soon" | "inspect";
  at: number;
}

export interface MotorState {
  motor: number;
  channel: number | null;
  pwm: number | null;
  /** Output normalised to 0..1 over the motor PWM range. */
  output: number | null;
  rpm: number | null;
  temp: number | null;
  current: number | null;
  status: MotorStatus;
}

export interface MotorHealthUpdate {
  motors: MotorState[];
  alert: MotorAlert | null;
  /** True when `alert` differs from the previous update (new, changed or cleared). */
  alertChanged: boolean;
}

export const MOTOR_HEALTH_DEFAULTS = {
  /**
   * Lone-motor rule. Each motor's normalised output (0..1 over MOT_PWM_MIN..MAX)
   * is low-pass filtered with this time constant; the score is the output of
   * the highest motor minus that of the second highest, the smaller of the
   * filtered and the as-sampled value (sustained, and still there now).
   */
  filterTauMs: 500,
  /**
   * Score at or above which a motor counts as "working alone" (fraction of the
   * PWM range), for 3-4 motors and for 5+ motors. With more motors the
   * neighbours share the correction for a weak one, so the lone gap is smaller
   * (ArduCopter SITL, motor 1 at 75 % / 50 % / 0 % thrust: quad 0.20 / 0.40 /
   * 0.34, hexa 0.083 / 0.18 / 0.28, octa - / 0.075 / 0.11; tri 0.50 at 50 %;
   * normal flight on every frame <= 0.016).
   */
  loneScore: 0.1,
  loneScoreMany: 0.06,
  manyMotors: 5,
  /** Warning (land soon) after the score has held this long. */
  loneWarnMs: 1500,
  /**
   * Small thrust losses on 6+ motor frames (audit pass 6): a lone score at or above
   * loneScoreWeak, on the same motor for loneWeakWarnMs, is a warning (never critical).
   * ArduCopter SITL, motor 1 at 75 % thrust: octa +/X/octaquad 0.038-0.040, Y6 0.054 (all under
   * loneScoreMany), hexa 0.083; normal flight (hover, full yaw, full-stick manoeuvres, climbs,
   * 12 m/s gusty wind) on every 6+ motor frame <= 0.016. Not on 5 motors (see warnAllowed).
   */
  loneScoreWeak: 0.03,
  loneWeakWarnMs: 3000,
  weakMinMotors: 6,
  /**
   * Critical (land now) after the score has held this long AND the motor is
   * saturated (within saturationMargin of MOT_SPIN_MAX: no correction left), or
   * the vehicle is tilted past corroborateTiltDeg or sinking faster than
   * corroborateSinkMs.
   */
  loneCritMs: 1000,
  saturationMargin: 0.03,
  corroborateTiltDeg: 40,
  corroborateSinkMs: 2,
  /**
   * Attitude lost: tilted past this with at least one motor saturated, for
   * attitudeLostMs. ArduCopter's default lean limit (ANGLE_MAX) is 30 deg; after a
   * motor loss on a hexa, once ArduPilot's thrust boost spreads the load, no
   * motor is alone at the top any more but the vehicle hangs at ~50 deg.
   * Only with attitude in the stream rows.
   */
  attitudeLostDeg: 45,
  attitudeLostMs: 1500,
  /**
   * A latched motor counts as recovered when its filtered output is within this
   * of the others' median, and not saturated, for recoverMs. (After ArduPilot's
   * thrust boost the dead motor is no longer alone at the top, but it stays
   * pinned at MOT_SPIN_MAX above the others' median: still latched.)
   */
  recoverImbalance: 0.05,
  recoverMs: 3000,
  /** All motors at/above saturation for allSaturatedMs: thrust limit. */
  allSaturatedMs: 2000,
  /** ESC: commanded at least this output... */
  escCommanded: 0.25,
  /** ...yet below this RPM... */
  escStoppedRpm: 300,
  /** ...for this long. */
  escStoppedMs: 600,
  escStaleMs: 2000,
  /** Autopilot-reported loss stays latched this long without a repeat (ArduPilot does not send "recovered"). */
  autopilotHoldMs: 15000,
};

/** What the lone-motor rule saw on the last sample (for replay tools and tests). */
export interface OutputRuleDebug {
  motor: number;
  /** Lone gap of the highest motor over the next: the smaller of filtered and as sampled. */
  score: number;
  /** Filtered output of the highest motor. */
  top: number;
  saturated: boolean;
  corroborated: boolean;
}

const median = (xs: number[]) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

function recommendation(tolerant: boolean, motor: number | null): Pick<MotorAlert, "recommendation" | "action"> {
  // 6+ motors: ArduPilot redistributes thrust, but whether that holds altitude
  // depends on the frame's thrust margin. In ArduCopter SITL a hexa X hovering at
  // 10 m that lost motor 1 tilted to ~52 deg and sank to ~0.1 m before it climbed
  // again, so the advice is the same immediate LAND, with a different explanation.
  if (tolerant) {
    return {
      action: "land_now",
      recommendation: motor === null
        ? "The vehicle has little or no thrust margin left: land now at the nearest safe spot and avoid manoeuvres."
        : `The flight controller is flying on the remaining motors without motor ${motor}, with little thrust and yaw margin left: land now at the nearest safe spot and avoid manoeuvres.`,
    };
  }
  return {
    action: "land_now",
    recommendation: "This frame has no spare motors: land now. If the vehicle is already uncontrollable, keep people clear.",
  };
}

const THRUST_LOSS_RE = /Potential Thrust Loss \((\d+)\)/i;
const LUA_LOST_RE = /Motors: lost motor (\d+)/i;
const LUA_RECOVERED_RE = /Motors: recovered/i;
const YAW_IMBALANCE_RE = /Yaw Imbalance/i;
const CRASH_RE = /Crash: Disarming/i;

export class MotorHealthMonitor {
  private frame: MotorFrameInfo | null = null;
  private opts = { ...MOTOR_HEALTH_DEFAULTS };
  private suspect: { motor: number; since: number; strongSince: number | null } | null = null;
  private latchedOutputs: { motor: number; level: AlertLevel; recoverSince: number | null; weak?: boolean } | null = null;
  private filtered: Map<number, number> = new Map();
  private filteredAt: number | null = null;
  private lastDebug: OutputRuleDebug | null = null;
  private allSatSince: number | null = null;
  private tiltedSince: number | null = null;
  private escLowSince = new Map<number, number>();
  private autopilot: MotorAlert | null = null;
  private lastAlertKey = "";
  private lastAlert: MotorAlert | null = null;

  constructor(opts: Partial<typeof MOTOR_HEALTH_DEFAULTS> = {}) {
    Object.assign(this.opts, opts);
  }

  setFrame(frame: MotorFrameInfo | null): void {
    this.frame = frame;
    this.resetOutputs();
    this.escLowSince.clear();
  }

  private resetOutputs(): void {
    this.suspect = null;
    this.latchedOutputs = null;
    this.filtered.clear();
    this.filteredAt = null;
    this.tiltedSince = null;
    this.lastDebug = null;
  }

  /** The lone-motor rule's view of the last sample, or null when it did not run. */
  debug(): OutputRuleDebug | null {
    return this.lastDebug;
  }

  getFrame(): MotorFrameInfo | null {
    return this.frame;
  }

  /** Feed an ArduPilot STATUSTEXT. Returns true when it was a motor-related message. */
  onStatusText(text: string, t: number): boolean {
    const tolerant = this.frame?.motorLossTolerant ?? false;
    let m = THRUST_LOSS_RE.exec(text) || LUA_LOST_RE.exec(text);
    if (m) {
      const motor = Number(m[1]);
      this.autopilot = {
        level: "critical", motor, source: "autopilot", at: t,
        reason: `Flight controller reports thrust loss on motor ${motor} ("${text.trim()}")`,
        ...recommendation(tolerant, motor),
      };
      return true;
    }
    if (LUA_RECOVERED_RE.test(text)) {
      this.autopilot = null;
      return true;
    }
    if (CRASH_RE.test(text)) {
      this.autopilot = { level: "critical", motor: null, source: "autopilot", at: t, reason: "Flight controller detected a crash and disarmed", recommendation: "Approach only after confirming the vehicle is disarmed.", action: "inspect" };
      return true;
    }
    if (YAW_IMBALANCE_RE.test(text)) {
      if (!this.autopilot || this.autopilot.level !== "critical") {
        this.autopilot = { level: "warning", motor: null, source: "autopilot", at: t, reason: `Flight controller reports a yaw imbalance ("${text.trim()}"): a motor may be mounted crooked or failing`, recommendation: "Land and inspect motor mounts and props.", action: "inspect" };
      }
      return true;
    }
    return false;
  }

  update(sample: MotorSample): MotorHealthUpdate {
    const frame = this.frame;
    const t = sample.t;
    const o = this.opts;
    const motors: MotorState[] = [];
    if (!frame) return this.finish([], null);

    const range = Math.max(1, frame.pwmMax - frame.pwmMin);
    for (const { motor, channel } of frame.motors) {
      const raw = channel ? sample.servo[channel - 1] : null;
      const pwm = typeof raw === "number" && raw > 0 ? raw : null;
      const esc = channel ? sample.esc?.[channel - 1] ?? null : null;
      const fresh = esc && t - esc.at <= o.escStaleMs ? esc : null;
      motors.push({
        motor, channel, pwm,
        output: pwm === null ? null : Math.max(0, Math.min(1, (pwm - frame.pwmMin) / range)),
        rpm: fresh?.rpm ?? null,
        temp: fresh?.temp ?? null,
        current: fresh?.current ?? null,
        status: pwm === null && !fresh ? "unknown" : "ok",
      });
    }

    let alert: MotorAlert | null = null;
    const consider = (a: MotorAlert | null) => {
      if (!a) return;
      if (!alert || (a.level === "critical" && alert.level !== "critical")) alert = a;
    };

    if (this.autopilot && t - this.autopilot.at > o.autopilotHoldMs) this.autopilot = null;
    if (!sample.armed) {
      this.resetOutputs();
      this.allSatSince = null;
      this.escLowSince.clear();
      // A crash message stays visible after the disarm it reports.
      if (this.autopilot && this.autopilot.action !== "inspect") this.autopilot = null;
      consider(this.autopilot);
      return this.finish(motors, alert);
    }

    consider(this.autopilot);
    if (this.autopilot?.motor) {
      const st = motors.find((m) => m.motor === this.autopilot!.motor);
      if (st) st.status = "error";
    }

    // ESC telemetry: commanded but not turning. Only when another motor's ESC
    // reports real RPM: telemetry without an RPM source (ArduPilot SITL, ESCs
    // that send only voltage/current/temperature) reads 0 RPM on every motor.
    const rpmMeasured = (self: MotorState) =>
      motors.some((m) => m !== self && m.rpm !== null && m.rpm >= o.escStoppedRpm);
    for (const st of motors) {
      if (st.rpm === null || st.output === null || !rpmMeasured(st)) {
        this.escLowSince.delete(st.motor);
        continue;
      }
      if (st.output >= o.escCommanded && st.rpm < o.escStoppedRpm) {
        const since = this.escLowSince.get(st.motor) ?? t;
        this.escLowSince.set(st.motor, since);
        if (t - since >= o.escStoppedMs) {
          st.status = "error";
          consider({
            level: "critical", motor: st.motor, source: "esc", at: t,
            reason: `ESC reports motor ${st.motor} at ${Math.round(st.rpm)} RPM while commanded to ${Math.round(st.output * 100)} %`,
            ...recommendation(frame.motorLossTolerant, st.motor),
          });
        }
      } else {
        this.escLowSince.delete(st.motor);
      }
    }
    // ESC telemetry lost for one motor while the others still report. ArduPilot
    // sends ESC telemetry in groups of four (ESC_TELEMETRY_1_TO_4, _5_TO_8, ...):
    // only a motor whose own group is still arriving (another ESC of the group is
    // fresh) counts. A whole group arriving late is the link or the stream (seen in
    // SITL on an overloaded machine: motors 5-6 of a hexa > 2 s old, 1-4 fresh).
    if (sample.esc && sample.esc.length) {
      const reporting = motors.filter((m) => m.channel && sample.esc![m.channel - 1]);
      const isFresh = (m: MotorState) => t - sample.esc![m.channel! - 1]!.at <= o.escStaleMs;
      const group = (m: MotorState) => Math.floor((m.channel! - 1) / 4);
      const fresh = reporting.filter(isFresh);
      if (fresh.length > 0 && fresh.length < reporting.length) {
        for (const m of reporting) {
          if (!isFresh(m) && m.status === "ok" && fresh.some((f) => group(f) === group(m))) {
            m.status = "warning";
            consider({ level: "warning", motor: m.motor, source: "esc", at: t, reason: `No ESC telemetry from motor ${m.motor} while the others still report`, recommendation: "Watch that motor; land if the vehicle starts to drift or yaw.", action: "inspect" });
          }
        }
      }
    }

    // Outputs: one motor working alone well above every other motor, sustained.
    const withOut = motors.filter((m) => m.output !== null) as Array<MotorState & { output: number }>;
    this.lastDebug = null;
    if (withOut.length >= 3 && withOut.length === motors.length) {
      const satAt = (frame.spinMax ?? 0.95) - o.saturationMargin;
      // Low-pass each motor's output (time-aware: stream rows are irregular).
      const dt = this.filteredAt === null ? null : Math.max(0, t - this.filteredAt);
      const a = dt === null ? 1 : 1 - Math.exp(-dt / Math.max(1, o.filterTauMs));
      for (const m of withOut) {
        const prev = this.filtered.get(m.motor);
        this.filtered.set(m.motor, prev === undefined ? m.output : prev + a * (m.output - prev));
      }
      this.filteredAt = t;
      const f = (m: MotorState) => this.filtered.get(m.motor) ?? 0;
      const ranked = [...withOut].sort((x, y) => f(y) - f(x));
      const top = ranked[0];
      // Filtered (sustained) and as sampled (still there now: the filter's tail
      // after a short manoeuvre does not count).
      const score = Math.min(f(top) - f(ranked[1]), top.output - Math.max(...ranked.slice(1).map((m) => m.output)));
      const saturated = top.output >= satAt;
      const tilt = Math.max(Math.abs(sample.roll ?? 0), Math.abs(sample.pitch ?? 0));
      const corroborated = tilt >= o.corroborateTiltDeg || (typeof sample.climb === "number" && sample.climb <= -o.corroborateSinkMs);
      this.lastDebug = { motor: top.motor, score, top: f(top), saturated, corroborated };

      const n = withOut.length;
      const strong = n >= o.manyMotors ? o.loneScoreMany : o.loneScore;
      const weak = n >= o.weakMinMotors ? o.loneScoreWeak : Infinity;
      // Odd motor counts (5, 7) are not yaw-balanced: a full yaw input alone can drive one motor
      // alone to the top for as long as it is held (SITL regular pentagon: lone score 0.13). There,
      // only the corroborated (critical) form of the rule counts.
      const warnAllowed = !(n >= o.manyMotors && n % 2 === 1);
      if (score >= Math.min(strong, weak)) {
        if (!this.suspect || this.suspect.motor !== top.motor) this.suspect = { motor: top.motor, since: t, strongSince: null };
        if (score >= strong) this.suspect.strongSince ??= t;
        else this.suspect.strongSince = null;
        const held = t - this.suspect.since;
        const strongHeld = this.suspect.strongSince === null ? -1 : t - this.suspect.strongSince;
        // A warning never replaces a critical latch (on this motor or another one).
        if (strongHeld >= o.loneCritMs && (saturated || corroborated)) {
          this.latchedOutputs = { motor: top.motor, level: "critical", recoverSince: null };
        } else if (warnAllowed && strongHeld >= o.loneWarnMs && this.latchedOutputs?.level !== "critical") {
          this.latchedOutputs = { motor: top.motor, level: "warning", recoverSince: null };
        } else if (warnAllowed && held >= o.loneWeakWarnMs && !this.latchedOutputs) {
          this.latchedOutputs = { motor: top.motor, level: "warning", recoverSince: null, weak: true };
        }
      } else {
        this.suspect = null;
      }
      if (this.latchedOutputs) {
        const latched = withOut.find((m) => m.motor === this.latchedOutputs!.motor);
        const rest = withOut.filter((m) => m !== latched).map(f);
        // A small-loss latch is held while that motor is still the one alone at the top.
        const stillHigh = !latched ? false : this.latchedOutputs.weak
          ? (top.motor === latched.motor && score >= weak / 2) || latched.output >= satAt
          : f(latched) - median(rest) >= o.recoverImbalance || latched.output >= satAt;
        if (!stillHigh) {
          this.latchedOutputs.recoverSince ??= t;
          if (t - this.latchedOutputs.recoverSince >= o.recoverMs) this.latchedOutputs = null;
        } else {
          this.latchedOutputs.recoverSince = null;
        }
      }
      if (this.latchedOutputs) {
        const { motor, level } = this.latchedOutputs;
        const st = motors.find((m) => m.motor === motor);
        if (level === "critical") {
          if (st) st.status = "error";
          consider({
            level: "critical", motor, source: "outputs", at: t,
            reason: `Motor ${motor} is driven to full output, well above every other motor: likely loss of thrust on motor ${motor} (prop, motor or ESC)`,
            ...recommendation(frame.motorLossTolerant, motor),
          });
        } else {
          if (st && st.status === "ok") st.status = "warning";
          consider({
            level: "warning", motor, source: "outputs", at: t,
            reason: `Motor ${motor} is working much harder than every other motor: a weak motor or prop, or a load far off centre`,
            recommendation: `Land soon and inspect motor ${motor}, its prop and the payload mounting. Land now if it reaches full output or the vehicle starts to tilt or sink.`,
            action: "land_soon",
          });
        }
      } else if (this.suspect) {
        const st = motors.find((m) => m.motor === this.suspect!.motor);
        if (st && st.status === "ok") st.status = "warning";
      }
      // Attitude lost: far past the lean limit with a motor at full output.
      if (tilt >= o.attitudeLostDeg && withOut.some((m) => m.output >= satAt)) {
        this.tiltedSince ??= t;
        if (t - this.tiltedSince >= o.attitudeLostMs) {
          const motor = this.latchedOutputs?.motor ?? null;
          consider({
            level: "critical", motor, source: "outputs", at: t,
            reason: `The vehicle is tilted ${Math.round(tilt)} deg with motors at full output: it is not holding attitude${motor ? ` (motor ${motor} suspected)` : ""}`,
            ...recommendation(frame.motorLossTolerant, motor),
          });
        }
      } else {
        this.tiltedSince = null;
      }
      // Every motor near full output: the vehicle is at its thrust limit.
      if (Math.min(...withOut.map((m) => m.output)) >= satAt) {
        this.allSatSince ??= t;
        if (t - this.allSatSince >= o.allSaturatedMs) {
          for (const m of motors) if (m.status === "ok") m.status = "warning";
          consider({ level: "warning", motor: null, source: "outputs", at: t, reason: "All motors near full output: the vehicle is at its thrust limit (overweight, low battery or a climb it cannot sustain)", recommendation: "Reduce climb and payload; land if it does not recover.", action: "land_soon" });
        }
      } else {
        this.allSatSince = null;
      }
    }
    return this.finish(motors, alert);
  }

  private finish(motors: MotorState[], alert: MotorAlert | null): MotorHealthUpdate {
    const key = alert ? `${alert.level}|${alert.motor}|${alert.source}|${alert.action}` : "";
    const alertChanged = key !== this.lastAlertKey;
    this.lastAlertKey = key;
    this.lastAlert = alert;
    return { motors, alert, alertChanged };
  }

  currentAlert(): MotorAlert | null {
    return this.lastAlert;
  }
}
