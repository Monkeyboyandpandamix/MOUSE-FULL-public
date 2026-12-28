/**
 * GPS-denied navigation on PX4 (EKF2). Pure functions; dispatched from
 * shared/gpsDenied.ts when the probe reports a PX4 autopilot.
 *
 * PX4 has no source sets: EKF2 fuses every enabled aiding source at the same
 * time (GNSS, optical flow, external vision, range finder, baro, mag). The
 * configuration therefore enables flow / vision fusion ALONGSIDE GPS, so that
 * when GPS is lost EKF2 simply keeps fusing what is left and the position
 * estimate degrades gracefully instead of being switched. There is nothing to
 * switch in flight, and MAV_CMD_SET_EKF_SOURCE_SET (ArduPilot) is never sent.
 *
 * Every name, value, range and reboot flag below was checked against PX4
 * v1.18.0 source (src/modules/...):
 *  - EKF2_EN, EKF2_HGT_REF (0 baro, 1 GNSS, 2 range, 3 vision; reboot_required),
 *    EKF2_SENS_EN (bitmask: 0 GNSS0, 1 GNSS1, 2 optical flow, 3 external vision,
 *    8 baro, 9 range finder, 10 mag; default 8191; applied while disarmed on a
 *    parameter update, EKF2.cpp initFusionControl), EKF2_NOAID_TOUT: ekf2/module.yaml
 *  - EKF2_GPS_CTRL (bits 0 lon/lat, 1 alt, 2 3D vel, 3 dual-antenna heading; default 7):
 *    ekf2/params_gnss.yaml
 *  - EKF2_OF_CTRL (boolean, default 1), EKF2_OF_DELAY (reboot_required): ekf2/params_optical_flow.yaml
 *  - EKF2_EV_CTRL (bits 0 horizontal position, 1 vertical position, 2 3D velocity,
 *    3 yaw; default 0), EKF2_EV_DELAY (ms, 0-300, reboot_required), EKF2_EV_QMIN:
 *    ekf2/params_external_vision.yaml
 *  - EKF2_RNG_CTRL (0 disabled, 1 conditional, 2 enabled; default 1): ekf2/params_range_finder.yaml
 *  - EKF2_BARO_CTRL: ekf2/params_barometer.yaml; EKF2_MAG_TYPE (5 = None): ekf2/params_magnetometer.yaml
 *  - COM_POS_FS_EPH (m, -1 disables, default 5), COM_VEL_FS_EVH, COM_GNSSLOSS_ACT
 *    (0 warning, 1 return, 2 land, 3 terminate), COM_POS_LOW_EPH/ACT:
 *    commander/commander_params.yaml; SYS_HAS_NUM_GNSS: lib/systemlib/system_params.yaml
 *  - Position-loss fallbacks (Position -> Altitude -> Stabilized; Auto/Offboard
 *    -> Return -> Land -> Descend): commander/failsafe/failsafe.cpp checkModeFallback
 *  - The EV observation buffer is allocated on the first sample
 *    (ekf2/EKF/estimator_interface.cpp setExtVisionData), so enabling vision
 *    needs no reboot, unlike ArduPilot's EKF3.
 *  - ESTIMATOR_SENSOR_FUSION_STATUS (development dialect, id 514): which
 *    sources EKF2 intends to fuse and is fusing (mavlink/streams/ESTIMATOR_SENSOR_FUSION_STATUS.hpp).
 */
import type { NavCapability, NavProbe, ParamChange, PlanOptions, SourcePlan } from "./gpsDenied";

/** EKF2_EV_CTRL bits. */
export const PX4_EV_CTRL = { HPOS: 1, VPOS: 2, VEL: 4, YAW: 8 } as const;
/** EKF2_SENS_EN bits. */
export const PX4_SENS_EN = { GNSS0: 1 << 0, GNSS1: 1 << 1, OF: 1 << 2, EV: 1 << 3, BARO: 1 << 8, RNG: 1 << 9, MAG: 1 << 10 } as const;
export const PX4_SENS_EN_ALL = 8191;
/** EKF2_HGT_REF values. */
export const PX4_HGT_REF = { BARO: 0, GNSS: 1, RANGE: 2, VISION: 3 } as const;
export const PX4_MAG_TYPE_NONE = 5;
/** COM_POS_FS_EPH default (m). */
export const PX4_POS_FS_EPH_DEFAULT = 5.0;
/** ESTIMATOR_SENSOR_FUSION_STATUS array index (ESTIMATOR_SENSOR_FUSION_SOURCE). */
export const PX4_FUSION_INDEX = { gps: 0, of: 1, ev: 2, agp: 3, baro: 4, rng: 5, mag: 6, aspd: 7, rngbcn: 8 } as const;

export const PX4_PROBE_PARAMS: string[] = [
  "EKF2_EN", "EKF2_SENS_EN", "EKF2_GPS_CTRL", "EKF2_OF_CTRL", "EKF2_EV_CTRL", "EKF2_RNG_CTRL",
  "EKF2_HGT_REF", "EKF2_BARO_CTRL", "EKF2_MAG_TYPE", "EKF2_EV_DELAY", "EKF2_OF_DELAY", "EKF2_EV_QMIN",
  "EKF2_NOAID_TOUT", "SENS_FLOW_MINHGT", "SENS_FLOW_MAXHGT",
  "COM_POS_FS_EPH", "COM_VEL_FS_EVH", "COM_GNSSLOSS_ACT", "SYS_HAS_NUM_GNSS", "COM_POS_LOW_EPH", "COM_POS_LOW_ACT",
];

/** PX4 parameters whose change needs a reboot (reboot_required in the v1.18 yaml). */
const PX4_REBOOT_PARAMS = new Set(["EKF2_HGT_REF", "EKF2_EV_DELAY", "EKF2_OF_DELAY", "EKF2_MAG_TYPE"]);

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

export interface Px4FusionFlags {
  gps: boolean;
  of: boolean;
  ev: boolean;
  baro: boolean;
  rng: boolean;
  mag: boolean;
}

export interface Px4NavDetail {
  ekf2Enabled: boolean;
  sensEn: number | null;
  heightRef: number | null;
  /** From ESTIMATOR_SENSOR_FUSION_STATUS when the vehicle sends it (null otherwise). */
  intended: Px4FusionFlags | null;
  active: Px4FusionFlags | null;
  /** COM_POS_FS_EPH (null when the parameter was not read). */
  positionFailsafeEphM: number | null;
}

function fusionFlags(arr: number[] | undefined): Px4FusionFlags | null {
  if (!Array.isArray(arr) || arr.length < 7) return null;
  const b = (i: number) => Number(arr[i]) !== 0; // GPS/AGP are per-instance bitmasks: any instance counts
  return { gps: b(PX4_FUSION_INDEX.gps), of: b(PX4_FUSION_INDEX.of), ev: b(PX4_FUSION_INDEX.ev), baro: b(PX4_FUSION_INDEX.baro), rng: b(PX4_FUSION_INDEX.rng), mag: b(PX4_FUSION_INDEX.mag) };
}

/** Names of the sources in a fusion-flag set, for display. */
export function px4FusionNames(f: Px4FusionFlags | null): string[] {
  if (!f) return [];
  const out: string[] = [];
  if (f.gps) out.push("GPS");
  if (f.of) out.push("optical flow");
  if (f.ev) out.push("vision");
  if (f.rng) out.push("rangefinder");
  if (f.baro) out.push("baro");
  if (f.mag) out.push("compass");
  return out;
}

/**
 * MAVLink ESTIMATOR_STATUS flags -> the EKF_STATUS_REPORT bit layout used by
 * shared/gpsDenied.ts. Bits 1..512 are identical. ESTIMATOR_STATUS bit 1024 is
 * ESTIMATOR_GPS_GLITCH, but EKF_STATUS_REPORT bit 1024 is EKF_UNINITIALIZED, so
 * it is moved to EKF_STATUS_REPORT's GPS-glitching bit (32768).
 */
export function px4EstimatorFlagsToEkfFlags(flags: number): number {
  const low = flags & 0x3ff;
  return (flags & 1024) ? low | 32768 : low;
}

function hasHorizontalPosition(ekfFlags: number): boolean {
  if (ekfFlags & 1024 || ekfFlags & 128) return false;
  return (ekfFlags & (8 | 16)) !== 0;
}

/** PX4 capability from a probe (same shape as the ArduPilot one, plus `px4`). */
export function assessPx4Capability(probe: NavProbe): NavCapability {
  const params = probe.params || {};
  const m = probe.messages || {};
  const warnings: string[] = [];
  const ekf2Enabled = num(params.EKF2_EN) !== 0;
  const sensEnRaw = num(params.EKF2_SENS_EN);
  const sensEn = sensEnRaw ?? PX4_SENS_EN_ALL; // absent before v1.18: every source enabled
  const intended = fusionFlags(m.fusion?.intended);
  const active = fusionFlags(m.fusion?.active);

  const gpsRaw = m.gpsRaw || null;
  const fixType = gpsRaw ? gpsRaw.fixType : null;
  const sats = gpsRaw ? gpsRaw.satellites : null;
  const gpsHealthy = gpsRaw ? fixType != null && fixType >= 3 && (sats == null || sats >= 6) : null;

  // Range finder: any downward DISTANCE_SENSOR (PX4 has one parameter per driver, so traffic is the evidence).
  const down = (m.distanceSensors || []).find((d) => d.orientation === 25) || null;
  const rngCtrl = num(params.EKF2_RNG_CTRL);
  const rfIssues: string[] = [];
  if (!down) rfIssues.push("No downward DISTANCE_SENSOR data was received (fit and enable a range finder facing down).");
  if (down && rngCtrl === 0) rfIssues.push("EKF2_RNG_CTRL = 0: EKF2 ignores the range finder.");
  if (down && !(sensEn & PX4_SENS_EN.RNG)) rfIssues.push("EKF2_SENS_EN has the range finder bit cleared.");
  const rangefinder = {
    configured: !!down,
    instance: null,
    receiving: !!down,
    distanceM: down ? down.currentM : null,
    maxM: down ? down.maxM : null,
    usable: !!down,
    issues: rfIssues,
  };

  // Optical flow: OPTICAL_FLOW_RAD from the vehicle (MAVLink-fed or on-board driver).
  const flowReceiving = !!m.opticalFlow && m.opticalFlow.count > 0;
  const flowIssues: string[] = [];
  if (!flowReceiving) flowIssues.push("No OPTICAL_FLOW_RAD data was received (no flow sensor, or its driver is not enabled).");
  if (flowReceiving && !down) flowIssues.push("Optical flow needs a working downward range finder for height above ground.");
  if (flowReceiving && num(params.EKF2_OF_CTRL) === 0) flowIssues.push("EKF2_OF_CTRL = 0: EKF2 ignores optical flow.");
  if (flowReceiving && !(sensEn & PX4_SENS_EN.OF)) flowIssues.push("EKF2_SENS_EN has the optical flow bit cleared.");
  const opticalFlow = {
    configured: flowReceiving,
    type: null,
    receiving: flowReceiving,
    quality: m.opticalFlow ? m.opticalFlow.quality : null,
    usable: flowReceiving && !!down,
    issues: flowIssues,
  };

  // External vision: companion traffic on this link, or EKF2 already fusing vision.
  const evCtrl = num(params.EKF2_EV_CTRL);
  const extTraffic = (!!m.extNav && m.extNav.count > 0) || !!m.vioHeartbeat;
  const evActive = !!active?.ev;
  const extIssues: string[] = [];
  if (!extTraffic && !evActive) extIssues.push("No VIO traffic seen and EKF2 is not fusing vision.");
  if (extTraffic && !evCtrl) extIssues.push("VIO traffic seen but EKF2_EV_CTRL = 0: EKF2 ignores it until vision fusion is enabled.");
  const extNav = {
    configured: !!evCtrl && evCtrl > 0,
    type: evCtrl,
    trafficSeen: extTraffic,
    usable: extTraffic || evActive,
    verified: extTraffic || evActive,
    issues: extIssues,
  };

  const estFlags = m.estimator ? px4EstimatorFlagsToEkfFlags(m.estimator.flags) : null;
  const combination =
    extNav.usable && opticalFlow.usable ? "extnav+optflow" : extNav.usable ? "extnav" : opticalFlow.usable ? "optflow" : "none";

  if (!ekf2Enabled) warnings.push("EKF2_EN = 0: EKF2 is disabled, so nothing here applies.");
  const eph = num(params.COM_POS_FS_EPH);
  if (eph != null && eph < 0) warnings.push("COM_POS_FS_EPH = -1: the position failsafe is disabled, so a vehicle whose estimate degrades keeps flying a position mode on it.");
  if (gpsRaw && fixType != null && fixType < 3) warnings.push(`GPS fitted but no 3D fix now (fix type ${fixType}).`);
  const gnssAct = num(params.COM_GNSSLOSS_ACT);
  if (gnssAct != null && gnssAct > 0 && (num(params.SYS_HAS_NUM_GNSS) ?? 0) > 0 && combination !== "none") {
    warnings.push(`COM_GNSSLOSS_ACT = ${gnssAct}: PX4 will ${gnssAct === 1 ? "return" : gnssAct === 2 ? "land" : "terminate"} on GNSS loss even though optical flow / vision could hold position. Left unchanged; set it to 0 (warning) yourself if you want to keep flying on them.`);
  }

  const summary =
    combination === "none"
      ? "No usable non-GPS navigation sensor: without GPS the vehicle cannot hold position. Fit optical flow + a downward range finder, or a companion-computer VIO."
      : `Non-GPS navigation available: ${combination === "extnav+optflow" ? "external vision (VIO) and optical flow" : combination === "extnav" ? "external vision (VIO)" : "optical flow + range finder"}, fused by PX4 EKF2 together with GPS.`;

  return {
    autopilot: "px4",
    ekf3: false,
    gps: { fitted: !!gpsRaw, paramName: null, fixType, satellites: sats, healthy: gpsHealthy },
    opticalFlow,
    rangefinder,
    extNav,
    ekf: { flags: estFlags, positionOk: estFlags == null ? null : hasHorizontalPosition(estFlags) },
    sourceSets: [],
    sourceSetSummary: [],
    onboardSwitcher: { installed: false, enabled: false, reporting: false, activeSet: null },
    pilotSourceSwitch: null,
    combination,
    summary,
    warnings,
    px4: {
      ekf2Enabled,
      sensEn: sensEnRaw,
      heightRef: num(params.EKF2_HGT_REF),
      intended,
      active,
      positionFailsafeEphM: eph,
    },
  };
}

export interface Px4PlanOptions extends PlanOptions {
  /** EKF2_EV_DELAY to write (ms, 0-300; reboot). Left unchanged when not given. */
  evDelayMs?: number;
  /**
   * The operator says a companion VIO is fitted. PX4 does not forward a
   * companion's ODOMETRY to other links and shows no sign of it until vision
   * fusion is enabled, so a VIO wired straight to the flight controller cannot
   * be detected from the ground before the first configuration.
   */
  visionFitted?: boolean;
}

/**
 * The EKF2 configuration for what is fitted. Enables optical flow and/or
 * external vision fusion next to GPS (never instead of it), keeps the height
 * reference off GPS, and makes sure the position failsafe is on. Refuses when
 * nothing usable is fitted (failsafeOnly then sets only the failsafe), or EKF2 is off.
 */
export function planPx4Configuration(cap: NavCapability, params: Record<string, number>, opts: Px4PlanOptions = {}): SourcePlan {
  const out: ParamChange[] = [];
  const warnings = [...cap.warnings];
  const cur = (n: string): number | null => num(params[n]);
  const add = (name: string, value: number, reason: string) => out.push({ name, value, current: cur(name), reason });
  const fusion: string[] = [];
  const finish = (base: Omit<SourcePlan, "changes" | "requiresReboot" | "params" | "scriptParams">): SourcePlan => {
    const changes = out.filter((c) => c.current == null || Math.abs(c.current - c.value) > 1e-6);
    return { ...base, params: out, changes, scriptParams: [], requiresReboot: changes.some((c) => PX4_REBOOT_PARAMS.has(c.name)), fusion };
  };
  const noSets = { 1: "not used on PX4", 2: "not used on PX4", 3: "not used on PX4" };
  const switching =
    "None needed: PX4 EKF2 fuses GPS, optical flow and vision at the same time. When GPS is lost it keeps fusing the others and the position estimate degrades gracefully; nothing is switched and no command is sent.";
  const failsafe = () => {
    const eph = cur("COM_POS_FS_EPH");
    if (eph == null) {
      warnings.push("COM_POS_FS_EPH was not read: the position failsafe could not be checked.");
      return;
    }
    add("COM_POS_FS_EPH", eph < 0 ? PX4_POS_FS_EPH_DEFAULT : eph,
      "Position failsafe: when the horizontal position error exceeds this, position modes fall back (Position -> Altitude; Hold/Mission/Offboard -> Return -> Land -> Descend) instead of flying on a bad estimate");
  };

  if (cap.autopilot !== "px4") {
    return finish({ ok: false, combination: cap.combination, refusedReason: "Not a PX4 flight controller.", sets: noSets, switching: "none", warnings });
  }
  if (cap.px4 && !cap.px4.ekf2Enabled) {
    return finish({ ok: false, combination: cap.combination, refusedReason: "EKF2 is disabled (EKF2_EN = 0); PX4 GPS-denied navigation needs EKF2.", sets: noSets, switching: "none", warnings });
  }
  if (opts.failsafeOnly) {
    failsafe();
    return finish({ ok: true, combination: cap.combination, sets: noSets, switching: "none (failsafe only)", warnings });
  }
  let combination = cap.combination;
  if (opts.visionFitted && !cap.extNav.usable) {
    combination = cap.opticalFlow.usable ? "extnav+optflow" : "extnav";
    warnings.push("Vision fusion enabled on the operator's word: no VIO traffic is visible on this link (PX4 does not forward it). After applying, check that EKF2 reports vision among the fused sources before flying.");
  }
  if (combination === "none") {
    const why = [cap.opticalFlow.issues, cap.rangefinder.issues, cap.extNav.issues].flat();
    return finish({
      ok: false,
      combination: "none",
      refusedReason: `No usable non-GPS navigation sensor is fitted, so there is nothing for EKF2 to fall back on. ${why.join(" ")} ` +
        "The position failsafe (COM_POS_FS_EPH) can still be checked so position modes give up rather than fly on a bad estimate: request failsafeOnly.",
      sets: noSets,
      switching: "none",
      warnings,
    });
  }

  const hasExt = combination === "extnav" || combination === "extnav+optflow";
  const hasFlow = combination === "optflow" || combination === "extnav+optflow";

  const sensCur = cur("EKF2_SENS_EN");
  if (sensCur != null) {
    let want = sensCur;
    if (hasFlow) want |= PX4_SENS_EN.OF | PX4_SENS_EN.RNG;
    if (hasExt) want |= PX4_SENS_EN.EV;
    add("EKF2_SENS_EN", want, "Let EKF2 use the fitted non-GPS sensors (bits are only added, never cleared)");
  }

  if (hasFlow) {
    add("EKF2_OF_CTRL", 1, "Fuse optical flow (alongside GPS)");
    const rng = cur("EKF2_RNG_CTRL");
    add("EKF2_RNG_CTRL", rng == null || rng === 0 ? 1 : rng, "Range finder for height above ground (needed to scale optical flow); 1 = conditional");
    fusion.push("optical flow velocity, with the range finder for height above ground");
  }
  if (hasExt) {
    const magNone = cur("EKF2_MAG_TYPE") === PX4_MAG_TYPE_NONE;
    const hgtRef = cur("EKF2_HGT_REF");
    const evCur = cur("EKF2_EV_CTRL") ?? 0;
    let ev = PX4_EV_CTRL.HPOS | PX4_EV_CTRL.VEL;
    if (magNone) ev |= PX4_EV_CTRL.YAW;
    if (hgtRef === PX4_HGT_REF.VISION && evCur & PX4_EV_CTRL.VPOS) ev |= PX4_EV_CTRL.VPOS;
    add("EKF2_EV_CTRL", ev,
      `Fuse vision horizontal position + velocity${magNone ? " + yaw (no compass)" : "; yaw stays on the compass, so the vision frame is rotated into the EKF frame"}`);
    if (opts.evDelayMs != null) {
      const d = Math.max(0, Math.min(300, Number(opts.evDelayMs)));
      add("EKF2_EV_DELAY", d, "Vision latency relative to the IMU (camera + processing + link)");
    } else if ((cur("EKF2_EV_DELAY") ?? 0) === 0) {
      warnings.push("EKF2_EV_DELAY = 0 ms: set it to your VIO pipeline latency (evDelayMs; needs a reboot) or the vision fusion will lag.");
    }
    fusion.push(`vision horizontal position and velocity${magNone ? " and yaw" : ""} from the companion (ODOMETRY)`);
  }

  // Height: never reference GPS when GPS can be lost.
  const hgt = cur("EKF2_HGT_REF");
  const baroOff = cur("EKF2_BARO_CTRL") === 0;
  if (hgt === PX4_HGT_REF.GNSS && cap.gps.fitted) {
    if (baroOff) warnings.push("EKF2_HGT_REF = GPS and the barometer is not fused (EKF2_BARO_CTRL = 0): height will jump when GPS is lost. Enable the barometer.");
    else add("EKF2_HGT_REF", PX4_HGT_REF.BARO, "Barometric height reference, so the height does not change reference when GPS is lost (reboot)");
  } else if (hgt === PX4_HGT_REF.RANGE || hgt === PX4_HGT_REF.VISION) {
    warnings.push(`EKF2_HGT_REF = ${hgt === PX4_HGT_REF.RANGE ? "range finder" : "vision"}: only right over flat ground. Left unchanged.`);
  }

  if (cap.gps.fitted) {
    const gpsCtrl = cur("EKF2_GPS_CTRL");
    if (gpsCtrl === 0) warnings.push("EKF2_GPS_CTRL = 0: GPS is not fused at all. Left unchanged.");
    fusion.unshift("GPS position and velocity (while it is healthy)");
  } else {
    warnings.push("No GPS is fitted: the vehicle has no global position. Set the EKF origin (SET_GPS_GLOBAL_ORIGIN, e.g. from the map) before flying modes that need one.");
  }
  fusion.push("barometer height");
  failsafe();
  if (hasExt && !cap.extNav.verified && cap.extNav.usable) warnings.push(...cap.extNav.issues);

  return finish({
    ok: true,
    combination,
    sets: noSets,
    switching,
    warnings,
  });
}
