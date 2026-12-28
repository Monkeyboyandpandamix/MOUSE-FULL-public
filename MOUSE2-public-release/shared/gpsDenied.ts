/**
 * GPS-denied navigation: what the flight controller can navigate with when GPS
 * is unavailable, and the ArduPilot EKF3 configuration for it.
 *
 * Pure functions, shared by the server (routes/gpsDenied.ts), the client
 * (status display, GPS-loss detection) and the tests. Every parameter name and
 * value below was checked against ArduPilot 4.7 source:
 *  - EK3_SRCn_POSXY/VELXY/POSZ/VELZ/YAW and EK3_SRC_OPTIONS:
 *      libraries/AP_NavEKF/AP_NavEKF_Source.{h,cpp}
 *  - MAV_CMD_SET_EKF_SOURCE_SET (param1 = 1..3):
 *      libraries/GCS_MAVLink/GCS_Common.cpp handle_command_set_ekf_source_set
 *  - FLOW_TYPE (10 = SITL, 5 = MAVLink ...): libraries/AP_OpticalFlow/AP_OpticalFlow.cpp
 *  - RNGFNDn_TYPE/ORIENT (25 = down)/MAX (metres in 4.7): libraries/AP_RangeFinder/AP_RangeFinder_Params.cpp
 *  - VISO_TYPE (1 MAVLink, 2 IntelT265, 3 VOXL): libraries/AP_VisualOdom/AP_VisualOdom.cpp
 *  - EK3_FLOW_USE (1 = navigation): libraries/AP_NavEKF3/AP_NavEKF3.cpp
 *  - FS_EKF_ACTION (1 = Land if the mode needs position) / FS_EKF_THRESH: ArduCopter/Parameters.cpp
 *  - GPS1_TYPE (GPS_TYPE before 4.6): libraries/AP_GPS/AP_GPS.cpp
 *  - EKF_STATUS_REPORT flags: ardupilotmega.xml EKF_STATUS_FLAGS
 *
 * PX4 (EKF2, no source sets) is handled in shared/gpsDeniedPx4.ts: the two
 * entry points below dispatch to it when the probe reports PX4.
 */
import { assessPx4Capability, planPx4Configuration, type Px4NavDetail } from "./gpsDeniedPx4";

/** EK3_SRCn_POSXY / VELXY / POSZ / VELZ values (AP_NavEKF_Source::SourceXY / SourceZ). */
export const EK3_SRC = {
  NONE: 0,
  BARO: 1,
  RANGEFINDER: 2,
  GPS: 3,
  BEACON: 4,
  OPTFLOW: 5,
  EXTNAV: 6,
  WHEEL_ENCODER: 7,
} as const;

/** EK3_SRCn_YAW values (AP_NavEKF_Source::SourceYaw). */
export const EK3_YAW = {
  NONE: 0,
  COMPASS: 1,
  GPS: 2,
  GPS_COMPASS_FALLBACK: 3,
  EXTNAV: 6,
  GSF: 8,
} as const;

/** EK3_SRC_OPTIONS bits. */
export const EK3_SRC_OPTION = {
  FUSE_ALL_VELOCITIES: 1 << 0,
  ALIGN_EXTNAV_POS_WHEN_USING_OPTFLOW: 1 << 1,
  SRC_PER_CORE: 1 << 3,
} as const;

/** EKF_STATUS_REPORT.flags (ardupilotmega EKF_STATUS_FLAGS). */
export const EKF_FLAG = {
  ATTITUDE: 1,
  VELOCITY_HORIZ: 2,
  VELOCITY_VERT: 4,
  POS_HORIZ_REL: 8,
  POS_HORIZ_ABS: 16,
  POS_VERT_ABS: 32,
  POS_VERT_AGL: 64,
  CONST_POS_MODE: 128,
  PRED_POS_HORIZ_REL: 256,
  PRED_POS_HORIZ_ABS: 512,
  UNINITIALIZED: 1024,
  GPS_GLITCHING: 32768,
} as const;

/** MAV_SENSOR_ORIENTATION / Rotation enum value of a downward-facing sensor (ROTATION_PITCH_270). */
export const ORIENT_DOWN = 25;
/** VISO_TYPE values. */
export const VISO_TYPE = { NONE: 0, MAVLINK: 1, INTEL_T265: 2, VOXL: 3 } as const;
/** MAV_CMD_SET_EKF_SOURCE_SET. */
export const MAV_CMD_SET_EKF_SOURCE_SET = 42007;

/** The on-board switcher's parameter prefix (scripts/ardupilot/mouse_gps_denied.lua). */
export const LUA_PARAM_PREFIX = "GDN_";
export const LUA_SCRIPT_NAME = "mouse_gps_denied.lua";

/** Parameters the capability probe reads. Missing ones simply do not exist on that firmware. */
export const PROBE_PARAMS: string[] = [
  "AHRS_EKF_TYPE", "EK3_ENABLE", "EK3_SRC_OPTIONS", "EK3_FLOW_USE",
  ...[1, 2, 3].flatMap((n) => ["POSXY", "VELXY", "POSZ", "VELZ", "YAW"].map((f) => `EK3_SRC${n}_${f}`)),
  "FLOW_TYPE", "FLOW_FXSCALER", "FLOW_FYSCALER",
  ...[1, 2, 3].flatMap((n) => [`RNGFND${n}_TYPE`, `RNGFND${n}_ORIENT`, `RNGFND${n}_MAX`, `RNGFND${n}_MIN`]),
  "VISO_TYPE",
  "GPS1_TYPE", "GPS_TYPE", "GPS2_TYPE",
  "FS_EKF_ACTION", "FS_EKF_THRESH",
  "SCR_ENABLE",
  `${LUA_PARAM_PREFIX}ENABLE`, `${LUA_PARAM_PREFIX}SET`,
  ...Array.from({ length: 16 }, (_, i) => `RC${i + 1}_OPTION`),
];

/** What scripts/mavlink_gps_denied.py `probe` reports. */
export interface NavProbe {
  autopilot: "ardupilot" | "px4" | "other";
  vehicleType?: number | null;
  params: Record<string, number>;
  listenedS: number;
  messages: {
    gpsRaw?: { fixType: number; satellites: number | null; ephM: number | null; velAccM: number | null; ageMs: number } | null;
    opticalFlow?: { quality: number; count: number; ageMs: number } | null;
    distanceSensors?: Array<{ orientation: number; currentM: number; minM: number; maxM: number; ageMs: number }>;
    extNav?: { kind: string; count: number; ageMs: number } | null;
    vioHeartbeat?: boolean;
    ekf?: { flags: number; velocityVariance: number; posHorizVariance: number; ageMs: number } | null;
    luaScript?: { activeSet: number; ageMs: number } | null;
    /** PX4: ESTIMATOR_STATUS flags (MAVLink ESTIMATOR_STATUS_FLAGS). */
    estimator?: { flags: number; ageMs: number } | null;
    /** PX4: ESTIMATOR_SENSOR_FUSION_STATUS per-source bitmasks (index = ESTIMATOR_SENSOR_FUSION_SOURCE). */
    fusion?: { intended: number[]; active: number[]; ageMs: number } | null;
  };
}

export type SensorCombination = "extnav+optflow" | "extnav" | "optflow" | "none";

export interface SourceSet {
  posxy: number;
  velxy: number;
  posz: number;
  velz: number;
  yaw: number;
}

export interface NavCapability {
  autopilot: NavProbe["autopilot"];
  ekf3: boolean;
  gps: {
    fitted: boolean;
    paramName: string | null;
    fixType: number | null;
    satellites: number | null;
    healthy: boolean | null;
  };
  opticalFlow: { configured: boolean; type: number | null; receiving: boolean; quality: number | null; usable: boolean; issues: string[] };
  rangefinder: { configured: boolean; instance: number | null; receiving: boolean; distanceM: number | null; maxM: number | null; usable: boolean; issues: string[] };
  extNav: { configured: boolean; type: number | null; trafficSeen: boolean; usable: boolean; verified: boolean; issues: string[] };
  ekf: { flags: number | null; positionOk: boolean | null };
  sourceSets: Array<SourceSet | null>;
  /** What each source set navigates on now, in words. */
  sourceSetSummary: string[];
  onboardSwitcher: { installed: boolean; enabled: boolean; reporting: boolean; activeSet: number | null };
  pilotSourceSwitch: number | null;
  combination: SensorCombination;
  summary: string;
  warnings: string[];
  /** PX4 only: EKF2 fusion state. */
  px4?: Px4NavDetail;
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

function readSourceSet(params: Record<string, number>, n: number): SourceSet | null {
  const p = (f: string) => num(params[`EK3_SRC${n}_${f}`]);
  const posxy = p("POSXY");
  const velxy = p("VELXY");
  if (posxy == null || velxy == null) return null;
  return { posxy, velxy, posz: p("POSZ") ?? EK3_SRC.BARO, velz: p("VELZ") ?? EK3_SRC.NONE, yaw: p("YAW") ?? EK3_YAW.COMPASS };
}

const SRC_NAMES: Record<number, string> = { 0: "none", 1: "baro", 2: "rangefinder", 3: "GPS", 4: "beacon", 5: "optical flow", 6: "external nav", 7: "wheel encoder" };
const YAW_NAMES: Record<number, string> = { 0: "none", 1: "compass", 2: "GPS", 3: "GPS/compass", 6: "external nav", 8: "GSF" };

export function describeSourceSet(s: SourceSet | null): string {
  if (!s) return "unknown";
  return `horizontal position ${SRC_NAMES[s.posxy] ?? s.posxy}, velocity ${SRC_NAMES[s.velxy] ?? s.velxy}, height ${SRC_NAMES[s.posz] ?? s.posz}, yaw ${YAW_NAMES[s.yaw] ?? s.yaw}`;
}

/** True when a source set navigates without GPS (and is not empty). */
export function isNonGpsSet(s: SourceSet | null): boolean {
  if (!s) return false;
  const usesGps = s.posxy === EK3_SRC.GPS || s.velxy === EK3_SRC.GPS || s.velz === EK3_SRC.GPS || s.posz === EK3_SRC.GPS;
  const hasHorizontal = s.velxy === EK3_SRC.OPTFLOW || s.velxy === EK3_SRC.EXTNAV || s.posxy === EK3_SRC.EXTNAV ||
    s.posxy === EK3_SRC.BEACON || s.velxy === EK3_SRC.WHEEL_ENCODER;
  return !usesGps && hasHorizontal;
}

/** Turn a probe into a capability summary: what is fitted, what works, and the honest verdict. */
export function assessCapability(probe: NavProbe): NavCapability {
  if (probe.autopilot === "px4") return assessPx4Capability(probe);
  const params = probe.params || {};
  const m = probe.messages || {};
  const warnings: string[] = [];
  const ekfType = num(params.AHRS_EKF_TYPE);
  const ekf3 = ekfType === 3 || (ekfType == null && num(params.EK3_ENABLE) === 1);

  // GPS: GPS1_TYPE (4.6+) or GPS_TYPE (older).
  const gpsParam = params.GPS1_TYPE != null ? "GPS1_TYPE" : params.GPS_TYPE != null ? "GPS_TYPE" : null;
  const gpsType = gpsParam ? num(params[gpsParam]) : null;
  const gpsFitted = gpsType == null ? !!m.gpsRaw : gpsType > 0;
  const fixType = m.gpsRaw ? m.gpsRaw.fixType : null;
  const sats = m.gpsRaw ? m.gpsRaw.satellites : null;

  // Rangefinder: the first instance facing down.
  let rfInstance: number | null = null;
  let rfMax: number | null = null;
  for (const n of [1, 2, 3]) {
    const type = num(params[`RNGFND${n}_TYPE`]);
    const orient = num(params[`RNGFND${n}_ORIENT`]);
    if (type && type > 0 && orient === ORIENT_DOWN) {
      rfInstance = n;
      rfMax = num(params[`RNGFND${n}_MAX`]);
      break;
    }
  }
  const downSensor = (m.distanceSensors || []).find((d) => d.orientation === ORIENT_DOWN) || null;
  const rfIssues: string[] = [];
  if (rfInstance == null) rfIssues.push("No downward-facing rangefinder configured (RNGFNDn_TYPE > 0 with RNGFNDn_ORIENT = 25).");
  else if (!downSensor) rfIssues.push(`RNGFND${rfInstance} is configured but no downward DISTANCE_SENSOR data was received.`);
  const rangefinder = {
    configured: rfInstance != null,
    instance: rfInstance,
    receiving: !!downSensor,
    distanceM: downSensor ? downSensor.currentM : null,
    maxM: rfMax ?? (downSensor ? downSensor.maxM : null),
    usable: rfInstance != null && !!downSensor,
    issues: rfIssues,
  };

  // Optical flow.
  const flowType = num(params.FLOW_TYPE);
  const flowIssues: string[] = [];
  const flowConfigured = !!flowType && flowType > 0;
  const flowReceiving = !!m.opticalFlow && m.opticalFlow.count > 0;
  if (!flowConfigured) flowIssues.push("No optical flow sensor configured (FLOW_TYPE = 0).");
  else if (!flowReceiving) flowIssues.push("FLOW_TYPE is set but no OPTICAL_FLOW data was received.");
  if (flowConfigured && !rangefinder.usable) flowIssues.push("Optical flow needs a working downward rangefinder for EKF3 height above ground.");
  if (flowConfigured && num(params.EK3_FLOW_USE) != null && params.EK3_FLOW_USE !== 1) flowIssues.push("EK3_FLOW_USE is not 1 (navigation).");
  const opticalFlow = {
    configured: flowConfigured,
    type: flowType,
    receiving: flowReceiving,
    quality: m.opticalFlow ? m.opticalFlow.quality : null,
    usable: flowConfigured && flowReceiving && rangefinder.usable,
    issues: flowIssues,
  };

  // External navigation (VIO / motion capture from a companion computer).
  const visoType = num(params.VISO_TYPE);
  const extTraffic = (!!m.extNav && m.extNav.count > 0) || !!m.vioHeartbeat;
  const extIssues: string[] = [];
  const extConfigured = !!visoType && visoType > 0;
  if (!extConfigured && !extTraffic) extIssues.push("No visual odometry configured (VISO_TYPE = 0) and no VIO traffic seen.");
  if (!extConfigured && extTraffic) extIssues.push("VIO traffic seen but VISO_TYPE = 0: the flight controller ignores it until VISO_TYPE is set (reboot needed).");
  if (extConfigured && !extTraffic) {
    extIssues.push("VISO_TYPE is set but no VIO traffic is visible on this link; the companion may be wired straight to the flight controller. The on-board switcher only switches while the flight controller reports visual odometry healthy.");
  }
  const extNav = {
    configured: extConfigured,
    type: visoType,
    trafficSeen: extTraffic,
    usable: extConfigured || extTraffic,
    verified: extTraffic,
    issues: extIssues,
  };

  const sourceSets = [1, 2, 3].map((n) => readSourceSet(params, n));
  const flags = m.ekf ? m.ekf.flags : null;
  const positionOk = flags == null ? null : ekfHasHorizontalPosition(flags);

  const luaInstalled = params[`${LUA_PARAM_PREFIX}ENABLE`] != null;
  const onboardSwitcher = {
    installed: luaInstalled,
    enabled: luaInstalled && params[`${LUA_PARAM_PREFIX}ENABLE`] === 1 && params.SCR_ENABLE === 1,
    reporting: !!m.luaScript,
    activeSet: m.luaScript ? m.luaScript.activeSet : null,
  };
  let pilotSourceSwitch: number | null = null;
  for (let i = 1; i <= 16; i++) if (params[`RC${i}_OPTION`] === 90) pilotSourceSwitch = i;

  const combination: SensorCombination =
    extNav.usable && opticalFlow.usable ? "extnav+optflow" : extNav.usable ? "extnav" : opticalFlow.usable ? "optflow" : "none";

  if (probe.autopilot !== "ardupilot") warnings.push("Only ArduPilot (EKF3) is configured by this tool; the flight controller is not reporting as ArduPilot.");
  else if (!ekf3) warnings.push("EKF3 is not the active estimator (AHRS_EKF_TYPE != 3); source sets only apply to EKF3.");
  if (num(params.FS_EKF_ACTION) === 0) warnings.push("FS_EKF_ACTION = 0: the EKF failsafe only reports, so a vehicle that loses its position estimate will drift.");
  if (opticalFlow.usable && (num(params.FLOW_FXSCALER) ?? 0) === 0 && (num(params.FLOW_FYSCALER) ?? 0) === 0 && flowType !== 10) {
    warnings.push("Optical flow scalers are at 0: run the ArduPilot optical flow calibration before relying on it.");
  }
  if (gpsFitted && fixType != null && fixType < 3) warnings.push(`GPS fitted but no 3D fix now (fix type ${fixType}).`);

  const summary =
    combination === "none"
      ? "No usable non-GPS navigation sensor: without GPS the vehicle cannot hold position. Fit optical flow + a downward rangefinder, or a companion-computer VIO."
      : `Non-GPS navigation available: ${combination === "extnav+optflow" ? "external navigation (VIO) with optical flow as backup" : combination === "extnav" ? "external navigation (VIO)" : "optical flow + rangefinder"}.`;

  return {
    autopilot: probe.autopilot,
    ekf3,
    gps: { fitted: gpsFitted, paramName: gpsParam, fixType, satellites: sats, healthy: m.gpsRaw ? gpsFixUsable({ gpsFixType: fixType, gpsSatellites: sats }) : null },
    opticalFlow,
    rangefinder,
    extNav,
    ekf: { flags, positionOk },
    sourceSets,
    sourceSetSummary: sourceSets.map(describeSourceSet),
    onboardSwitcher,
    pilotSourceSwitch,
    combination,
    summary,
    warnings,
  };
}

export interface ParamChange {
  name: string;
  value: number;
  current: number | null;
  reason: string;
}

export interface SourcePlan {
  ok: boolean;
  combination: SensorCombination;
  refusedReason?: string;
  /** Every parameter the configuration wants, with the current value. */
  params: ParamChange[];
  /** Only those that differ from the current value (what an apply writes). */
  changes: ParamChange[];
  /** Written only once the on-board switcher's parameters exist (after the script has run). */
  scriptParams: ParamChange[];
  requiresReboot: boolean;
  sets: { 1: string; 2: string; 3: string };
  switching: string;
  warnings: string[];
  /** PX4 only: what EKF2 will fuse at the same time (there are no source sets). */
  fusion?: string[];
}

const REBOOT_PARAMS = new Set(["AHRS_EKF_TYPE", "EK3_ENABLE", "VISO_TYPE", "SCR_ENABLE", "FLOW_TYPE"]);
const SRC_FIELDS = ["POSXY", "VELXY", "POSZ", "VELZ", "YAW"];

/**
 * EKF3 allocates its external-navigation buffers only at boot, and only if some
 * source set already uses ExtNav (AP_NavEKF3_core.cpp setup_core,
 * AP_NavEKF_Source::ext_nav_enabled). Adding ExtNav to a source set therefore
 * needs a reboot, or switching to that set fuses nothing (found in SITL).
 */
function extNavNewlyUsed(params: Record<string, number>, changes: ParamChange[]): boolean {
  const names: string[] = [];
  for (let s = 1; s <= 3; s += 1) for (const f of SRC_FIELDS) names.push(`EK3_SRC${s}_${f}`);
  const before = names.some((n) => num(params[n]) === EK3_SRC.EXTNAV);
  const after = names.some((n) => {
    const ch = changes.find((c) => c.name === n);
    return (ch ? ch.value : num(params[n])) === EK3_SRC.EXTNAV;
  });
  return !before && after;
}

export interface PlanOptions {
  /** Install/enable the on-board Lua switcher (default true). */
  onboardSwitcher?: boolean;
  /** Only the failsafe part (used when nothing usable is fitted and the operator wants the land-not-drift behaviour). */
  failsafeOnly?: boolean;
  /** PX4 only: EKF2_EV_DELAY to write (ms). */
  evDelayMs?: number;
  /** PX4 only: the operator says a companion VIO is fitted (it cannot be seen before vision fusion is on). */
  visionFitted?: boolean;
}

/**
 * The EKF3 source configuration for what is fitted. Source set 1 = GPS (when a
 * GPS is fitted), set 2 = the best non-GPS source (ExtNav, else optical flow),
 * set 3 = the other non-GPS source when both are fitted, else a copy of set 2.
 * Without a GPS, set 1 is the non-GPS source and no switching is needed.
 * Refuses (ok: false) when nothing usable is fitted, or the autopilot is not ArduPilot.
 */
export function planSourceConfiguration(cap: NavCapability, params: Record<string, number>, opts: PlanOptions = {}): SourcePlan {
  if (cap.autopilot === "px4") return planPx4Configuration(cap, params, opts);
  const wantSwitcher = opts.onboardSwitcher !== false;
  const out: ParamChange[] = [];
  const scriptParams: ParamChange[] = [];
  const warnings = [...cap.warnings];
  const cur = (n: string): number | null => num(params[n]);
  const add = (name: string, value: number, reason: string) => out.push({ name, value, current: cur(name), reason });
  const failsafe = () => {
    const action = cur("FS_EKF_ACTION");
    add("FS_EKF_ACTION", action == null || action === 0 ? 1 : action, "EKF failsafe: Land when the position estimate is lost in a mode that needs it (instead of drifting)");
    const thresh = cur("FS_EKF_THRESH");
    add("FS_EKF_THRESH", thresh == null || thresh <= 0 ? 0.8 : thresh, "EKF failsafe threshold (0.8 = ArduPilot default; 0 would disable it)");
  };
  const finish = (base: Omit<SourcePlan, "changes" | "requiresReboot" | "params" | "scriptParams">): SourcePlan => {
    const changes = out.filter((c) => c.current == null || Math.abs(c.current - c.value) > 1e-6);
    return {
      ...base,
      params: out,
      changes,
      scriptParams,
      requiresReboot: changes.some((c) => REBOOT_PARAMS.has(c.name)) || extNavNewlyUsed(params, changes),
    };
  };
  const emptySets = { 1: "unchanged", 2: "unchanged", 3: "unchanged" };

  if (cap.autopilot !== "ardupilot") {
    return finish({ ok: false, combination: cap.combination, refusedReason: "Only ArduPilot flight controllers (EKF3 source sets) can be configured here.", sets: emptySets, switching: "none", warnings });
  }
  if (opts.failsafeOnly) {
    failsafe();
    return finish({ ok: true, combination: cap.combination, sets: emptySets, switching: "none (failsafe only)", warnings });
  }
  if (cap.combination === "none") {
    const why = [cap.opticalFlow.issues, cap.rangefinder.issues, cap.extNav.issues].flat();
    return finish({
      ok: false,
      combination: "none",
      refusedReason: `No usable non-GPS navigation sensor is fitted, so there is nothing to switch to. ${why.join(" ")} ` +
        "The EKF failsafe (FS_EKF_ACTION) can still be set so the vehicle lands rather than drifts: request failsafeOnly.",
      sets: emptySets,
      switching: "none",
      warnings,
    });
  }

  if (!cap.ekf3) {
    add("AHRS_EKF_TYPE", 3, "Source sets are an EKF3 feature");
    add("EK3_ENABLE", 1, "Source sets are an EKF3 feature");
  }

  const visoType = cur("VISO_TYPE") ?? 0;
  const extnavSet: SourceSet = {
    posxy: EK3_SRC.EXTNAV,
    velxy: EK3_SRC.EXTNAV,
    posz: EK3_SRC.BARO,
    velz: EK3_SRC.EXTNAV,
    // The T265/VOXL backends align the camera's yaw to the AHRS; the plain
    // MAVLink backend does not, so its yaw would jump on a switch: use the compass there.
    yaw: visoType === VISO_TYPE.INTEL_T265 || visoType === VISO_TYPE.VOXL ? EK3_YAW.EXTNAV : EK3_YAW.COMPASS,
  };
  const flowSet: SourceSet = { posxy: EK3_SRC.NONE, velxy: EK3_SRC.OPTFLOW, posz: EK3_SRC.BARO, velz: EK3_SRC.NONE, yaw: EK3_YAW.COMPASS };
  const s1yaw = cur("EK3_SRC1_YAW");
  const gpsSet: SourceSet = {
    posxy: EK3_SRC.GPS,
    velxy: EK3_SRC.GPS,
    posz: EK3_SRC.BARO,
    velz: EK3_SRC.GPS,
    yaw: s1yaw === EK3_YAW.GPS || s1yaw === EK3_YAW.GPS_COMPASS_FALLBACK || s1yaw === EK3_YAW.COMPASS ? s1yaw : EK3_YAW.COMPASS,
  };
  const hasExt = cap.combination === "extnav" || cap.combination === "extnav+optflow";
  const hasFlow = cap.combination === "optflow" || cap.combination === "extnav+optflow";
  const primaryNonGps = hasExt ? extnavSet : flowSet;
  const secondaryNonGps = hasExt && hasFlow ? flowSet : primaryNonGps;

  let sets: [SourceSet, SourceSet, SourceSet];
  let switching: string;
  if (cap.gps.fitted) {
    sets = [gpsSet, primaryNonGps, secondaryNonGps];
    switching = wantSwitcher
      ? "On-board: the M.O.U.S.E. Lua switcher moves to source set 2 when GPS is lost and the non-GPS source is healthy, and back to set 1 when GPS has been healthy for 10 s; it works without the ground link. The server's telemetry stream does the same as a supervised fallback when the script is not running."
      : "Server: the telemetry stream switches source sets on GPS loss (needs the ground link). Install the on-board switcher so it works when the link is down.";
  } else {
    sets = [primaryNonGps, secondaryNonGps, secondaryNonGps];
    switching = "No GPS fitted: set 1 is the non-GPS source, so no switching is needed.";
    warnings.push("No GPS is fitted: the vehicle has no absolute position. Set an EKF origin (e.g. from the map) before flying modes that need one.");
  }
  sets.forEach((s, i) => {
    const n = i + 1;
    const why = n === 1 ? (cap.gps.fitted ? "Source set 1: GPS" : "Source set 1: non-GPS (no GPS fitted)") : `Source set ${n}: ${describeSourceSet(s)}`;
    add(`EK3_SRC${n}_POSXY`, s.posxy, why);
    add(`EK3_SRC${n}_VELXY`, s.velxy, why);
    add(`EK3_SRC${n}_POSZ`, s.posz, `${why} (barometer height in every set so height does not jump on a switch)`);
    add(`EK3_SRC${n}_VELZ`, s.velz, why);
    add(`EK3_SRC${n}_YAW`, s.yaw, why);
  });
  add(
    "EK3_SRC_OPTIONS",
    hasExt && hasFlow ? EK3_SRC_OPTION.ALIGN_EXTNAV_POS_WHEN_USING_OPTFLOW : 0,
    hasExt && hasFlow
      ? "Keep the ExtNav position aligned while flying on optical flow; do not fuse all sets' velocities at once"
      : "Fuse only the active set's velocities",
  );
  if (hasFlow) add("EK3_FLOW_USE", 1, "Use optical flow for navigation");
  if (cap.extNav.trafficSeen && !cap.extNav.configured) {
    add("VISO_TYPE", VISO_TYPE.MAVLINK, "VIO traffic seen: accept VISION_POSITION_ESTIMATE / ODOMETRY from the companion");
  }
  failsafe();

  if (cap.gps.fitted && wantSwitcher) {
    add("SCR_ENABLE", 1, "Lua scripting for the on-board GPS-loss source switcher");
    scriptParams.push({ name: `${LUA_PARAM_PREFIX}ENABLE`, value: 1, current: cur(`${LUA_PARAM_PREFIX}ENABLE`), reason: "Enable the on-board switcher" });
    scriptParams.push({ name: `${LUA_PARAM_PREFIX}SET`, value: 2, current: cur(`${LUA_PARAM_PREFIX}SET`), reason: "Source set to use without GPS" });
  }
  if (cap.pilotSourceSwitch != null) {
    warnings.push(`RC${cap.pilotSourceSwitch}_OPTION = 90 (EKF source switch): moving that switch overrides the automatic choice; the on-board switcher then waits 30 s before acting again.`);
  }
  if (hasExt && !cap.extNav.verified) warnings.push(...cap.extNav.issues);

  return finish({
    ok: true,
    combination: cap.combination,
    sets: { 1: describeSourceSet(sets[0]), 2: describeSourceSet(sets[1]), 3: describeSourceSet(sets[2]) },
    switching,
    warnings,
  });
}

/** EKF has a horizontal position estimate the vehicle can hold on (absolute or relative). */
export function ekfHasHorizontalPosition(flags: number): boolean {
  if (flags & EKF_FLAG.UNINITIALIZED) return false;
  if (flags & EKF_FLAG.CONST_POS_MODE) return false;
  return (flags & (EKF_FLAG.POS_HORIZ_ABS | EKF_FLAG.POS_HORIZ_REL)) !== 0;
}

/**
 * Whether a telemetry row shows a usable GPS. The flight controller keeps
 * sending GLOBAL_POSITION_INT from its EKF while GPS is lost, so "a position
 * is present" says nothing about GPS: this looks at the GPS fix type and
 * satellite count instead. Returns null when the row carries neither (unknown).
 */
export function gpsFixUsable(row: { gpsFixType?: unknown; gpsSatellites?: unknown }, minSatellites = 6): boolean | null {
  const fix = num(row.gpsFixType);
  const sats = num(row.gpsSatellites);
  if (fix == null && sats == null) return null;
  if (fix != null && fix < 3) return false;
  if (sats != null && sats < minSatellites) return false;
  return true;
}

export type FcNavSource = "gps" | "non_gps" | "none" | "unknown";

/**
 * What the flight controller is navigating on, from a telemetry row: GPS when
 * GPS is usable and the EKF has position; non-GPS when GPS is not usable but the
 * EKF still has a position (flow / VIO source set); none when neither.
 */
export function fcNavigationSource(row: { gpsFixType?: unknown; gpsSatellites?: unknown; ekfFlags?: unknown; navSourceSet?: unknown; fusedSources?: unknown }, minSatellites = 6): FcNavSource {
  const gps = gpsFixUsable(row, minSatellites);
  const flags = num(row.ekfFlags);
  const set = num(row.navSourceSet);
  if (flags == null) return gps == null ? "unknown" : gps ? "gps" : "unknown";
  const hasPos = ekfHasHorizontalPosition(flags);
  if (!hasPos) return "none";
  // PX4: which sources EKF2 is fusing right now (telemetry stream, ESTIMATOR_SENSOR_FUSION_STATUS).
  if (Array.isArray(row.fusedSources)) {
    const fused = row.fusedSources as unknown[];
    if (fused.includes("gps")) return "gps";
    if (fused.includes("of") || fused.includes("ev")) return "non_gps";
  }
  if (set != null && set > 1) return "non_gps";
  if (gps === false) return "non_gps";
  return "gps";
}
