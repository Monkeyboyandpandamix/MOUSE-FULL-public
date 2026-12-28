// Module-level helpers and state of the API routes, shared by server/routes.ts
// and the route modules in this directory.
import { WebSocket } from "ws";
import { connectionIdentity } from "../mavlinkConnection";
import { existsSync, mkdirSync } from "fs";
import { randomBytes } from "crypto";
import { readFile, writeFile } from "fs/promises";
import path from "path";
import { CommandService } from "../commandService";
import { OfflineSyncIdempotencyStore } from "../offlineSyncIdempotency";
import {
  loadSessionsAtStartup,
  type ServerSession,
} from "../sessionStore";
import { redactCommand } from "../redact";
import { type PermissionId } from "@shared/permissions";
import { missionExecutionService, automationService, mapping3DService } from "../services/index.js";
import {
  requirePermission,
} from "../routes/middleware";
import { resolveDataDir } from "../dataDir";

/** Mutable module state shared by route modules (reassigned, so not plain exports). */
export const runtimeProcs: {
  serialPassthrough: any;
  rtkNtrip: any;
  gpsInject: any;
  runtimeStateFlushTimer: NodeJS.Timeout | null;
  wsBroadcast: ((type: string, data: any) => void) | null;
} = {
  serialPassthrough: null,
  rtkNtrip: null,
  gpsInject: null,
  runtimeStateFlushTimer: null,
  wsBroadcast: null,
};

// Defined in server/pythonEnv.ts so modules can use them without this file's imports.
export { PYTHON_EXEC, SCRIPTS_DIR } from "../pythonEnv";

/** Strict allowlists for shell-interpolated params to prevent command injection */
export const SAFE_PORT_DEVICE = /^[a-zA-Z0-9/_.\-]+$/;
export const SAFE_AT_CMD = /^[A-Za-z0-9&=\?*\#\-]+$/;
export const SAFE_HOST = /^[a-zA-Z0-9.\-]+$/;
export const SAFE_MOUNT = /^[a-zA-Z0-9_\-]+$/;
export const SAFE_USER = /^[a-zA-Z0-9_\-]+$/;
export const SAFE_CREDENTIAL = /^[a-zA-Z0-9_\-.\~]+$/;
export const SAFE_CONN = /^[a-zA-Z0-9/_.\-:]+$/;

export function validateShellArg(value: string, pattern: RegExp, name: string, maxLen = 256): string {
  const v = String(value ?? "").trim();
  if (v.length > maxLen) throw new Error(`Invalid ${name}: too long`);
  if (!pattern.test(v)) throw new Error(`Invalid ${name}: disallowed characters`);
  return v;
}


/** Strict allowlist for values substituted into shell commands. Rejects shell metacharacters. */
export function allowlistShellArg(value: string, kind: "port" | "cmd" | "host" | "mount" | "user" | "pass" | "conn"): string {
  const s = String(value || "").trim();
  const patterns: Record<string, RegExp> = {
    port: /^[a-zA-Z0-9\/_\-\.]+$/,
    cmd: /^[A-Za-z0-9\&\=\?\*\#\-]+$/,
    host: /^[a-zA-Z0-9\.\-]+$/,
    mount: /^[a-zA-Z0-9_\-]+$/,
    // Empty is allowed: anonymous NTRIP casters (NTRIP-ANON). A password then must be empty too.
    user: /^[a-zA-Z0-9_.\-]*$/,
    pass: /^[^\s\;\,\|\&\$\`\'\"\\<>]*$/,
    conn: /^[a-zA-Z0-9\/_\-\.\:\,]+$/,
  };
  if (!patterns[kind].test(s) || s.length > 512) {
    throw new Error(`Invalid ${kind} parameter: disallowed characters or length`);
  }
  return s;
}

export const USE_DB = process.env.USE_DB === "1" || process.env.USE_DB === "true";
export const commandService = new CommandService();
export const offlineSyncIdempotency = new OfflineSyncIdempotencyStore();
export interface MissionRunRecord {
  id: string;
  missionId: string;
  status: "queued" | "uploading" | "arming" | "starting" | "running" | "completed" | "stopped" | "failed";
  error: string | null;
  createdAt: string;
  updatedAt: string;
  connectionString: string;
  commandIds: string[];
  expectedCompletionAt?: string | null;
  completedAt?: string | null;
  completionSource?: "fc_progress" | "explicit_signal";
  waypointCount?: number | null;
  currentWaypointIndex?: number | null;
  progressUpdatedAt?: string | null;
  /** The drone whose connection is this run's link, when one is registered. */
  droneId?: string | null;
}
export const missionRuns = new Map<string, MissionRunRecord>();
export const missionRunProgressMonitors = new Map<string, NodeJS.Timeout>();
export interface AutomationRunRecord {
  id: string;
  scriptId: string;
  scriptName: string;
  trigger: string;
  reason: string;
  status: "queued" | "running" | "completed" | "failed";
  error: string | null;
  result: unknown;
  createdAt: string;
  updatedAt: string;
  commandId: string | null;
  requestedBy: {
    userId: string;
    role: string;
    name: string;
  };
}
export const automationRuns = new Map<string, AutomationRunRecord>();

// Per-drone command lease: connectionString -> { userId, userName, acquiredAt }
export const COMMAND_LEASE_TTL_MS = 2 * 60 * 1000;
export const commandLeases = new Map<string, { userId: string; userName: string; acquiredAt: number }>();
// Keyed by connectionIdentity(): equivalent spellings of one link (udp:/udpout:,
// serial device with or without a baud, ...) share a lease, or a second user
// could reach the same drone around it.
export const getCommandLease = (connectionString: string) => {
  const key = connectionIdentity(connectionString);
  if (!key) return null;
  const lease = commandLeases.get(key);
  if (!lease) return null;
  if (Date.now() - lease.acquiredAt > COMMAND_LEASE_TTL_MS) {
    commandLeases.delete(key);
    return null;
  }
  return lease;
};
export const acquireCommandLease = (connectionString: string, userId: string, userName: string) => {
  const key = connectionIdentity(connectionString);
  if (!key) return;
  commandLeases.set(key, { userId, userName, acquiredAt: Date.now() });
};

export const oauthStateStore = new Map<string, { createdAt: number; userId: string | null }>();
export const airspaceCache = new Map<string, { expiresAt: number; payload: any }>();
export const staticAirspaceCache = new Map<string, any>();
export const serialPassthroughState = {
  running: false,
  command: "",
  startedAt: null as string | null,
  message: "Not running",
};
export const rtkNtripState = {
  running: false,
  command: "",
  startedAt: null as string | null,
  host: "",
  port: 0,
  mountpoint: "",
  message: "Not running",
};
export const gpsInjectState = {
  running: false,
  command: "",
  startedAt: null as string | null,
  profileId: "",
  message: "Not running",
};
export const firmwareState: {
  busy: boolean;
  progress: number;
  status: "idle" | "running" | "completed" | "failed";
  message: string;
  lastRunAt: string | null;
} = {
  busy: false,
  progress: 0,
  status: "idle",
  message: "No firmware operation yet",
  lastRunAt: null,
};
export const calibrationState: Record<string, { status: "idle" | "running" | "completed" | "failed"; lastRunAt: string | null; message?: string; ack?: number | null }> = {
  compass: { status: "idle", lastRunAt: null },
  accel: { status: "idle", lastRunAt: null },
  radio: { status: "idle", lastRunAt: null },
  esc: { status: "idle", lastRunAt: null },
  gyro: { status: "idle", lastRunAt: null },
  baro: { status: "idle", lastRunAt: null },
  level: { status: "idle", lastRunAt: null },
};
export interface AudioSystemState {
  deviceType: "gpio" | "usb" | "buzzer";
  deviceId: string;
  volume: number;
  live: { active: boolean; source: string; startedAt: string | null };
  droneMic: { enabled: boolean; listening: boolean; volume: number; updatedAt: string | null };
  lastTtsAt: string | null;
  lastBuzzerTone: string | null;
}
export interface Mapping3DState {
  active: boolean;
  framesCaptured: number;
  coveragePercent: number;
  confidence: number;
  trackX: number;
  trackY: number;
  distanceEstimate: number;
  coverageBins: Set<string>;
  trajectory: Array<{ x: number; y: number; t: number; conf: number }>;
  lastFrameAt: string | null;
  lastModelPath: string | null;
  lastModelGeneratedAt: string | null;
}
export type AudioSessionMode = "listen" | "talk" | "duplex";
export interface AudioBridgeSession {
  sessionId: string;
  userId: string;
  userRole: string;
  userName: string;
  droneId: string;
  mode: AudioSessionMode;
  connectedAt: string;
  updatedAt: string;
  active: boolean;
}
export const audioState: AudioSystemState = {
  deviceType: "gpio",
  deviceId: "gpio-default",
  volume: 80,
  live: { active: false, source: "operator-mic", startedAt: null },
  droneMic: { enabled: false, listening: false, volume: 70, updatedAt: null },
  lastTtsAt: null,
  lastBuzzerTone: null,
};
export const mappingState: Mapping3DState = {
  active: true,
  framesCaptured: 0,
  coveragePercent: 0,
  confidence: 0,
  trackX: 0,
  trackY: 0,
  distanceEstimate: 0,
  coverageBins: new Set<string>(),
  trajectory: [],
  lastFrameAt: null,
  lastModelPath: null,
  lastModelGeneratedAt: null,
};
export const DATA_DIR = resolveDataDir();
export const CLOUD_RUNTIME_CONFIG_FILE = path.join(DATA_DIR, "cloud_runtime_config.json");
export const RTK_PROFILE_FILE = path.join(DATA_DIR, "rtk_profiles.json");
export const RUNTIME_STATE_FILE = path.join(DATA_DIR, "runtime_state.json");
export const PLUGINS_DIR = path.resolve(process.cwd(), "plugins");
export const PLUGIN_STATE_FILE = path.join(DATA_DIR, "plugin_state.json");
export const FIRMWARE_CATALOG_FILE = path.join(DATA_DIR, "firmware_catalog.json");
export const MEDIA_STAGING_DIR = path.join(DATA_DIR, "media_staging");
export const OPTIONAL_HARDWARE_PROFILES: Record<string, Array<{ name: string; value: number }>> = {
  dronecan_core: [
    { name: "CAN_P1_DRIVER", value: 1 },
    { name: "CAN_D1_PROTOCOL", value: 1 },
  ],
  dronecan_periph_scan: [
    { name: "CAN_P1_DRIVER", value: 1 },
    { name: "CAN_D1_PROTOCOL", value: 1 },
    { name: "CAN_D1_UC_NODE", value: 10 },
  ],
  rangefinder_lidar: [
    { name: "RNGFND1_TYPE", value: 8 },
    { name: "RNGFND1_ORIENT", value: 25 },
    { name: "RNGFND1_MAX_CM", value: 4000 },
  ],
  rangefinder_secondary: [
    { name: "RNGFND2_TYPE", value: 8 },
    { name: "RNGFND2_ORIENT", value: 0 },
    { name: "RNGFND2_MAX_CM", value: 4000 },
  ],
  battery_monitor_dual: [
    { name: "BATT_MONITOR", value: 4 },
    { name: "BATT2_MONITOR", value: 4 },
    { name: "BATT_ARM_VOLT", value: 10.5 },
  ],
  battery_monitor_smart: [
    { name: "BATT_MONITOR", value: 16 },
    { name: "BATT_FS_LOW_ACT", value: 2 },
    { name: "BATT_ARM_MAH", value: 200 },
  ],
  optical_flow: [
    { name: "FLOW_TYPE", value: 5 },
    { name: "FLOW_ORIENT_YAW", value: 0 },
    // EKF source sets (GPS in set 1, flow in set 2, switching) are configured by
    // GPS-Denied Navigation setup (/api/gps-denied/configure); EK3_SRC1_VELXY = 5
    // here mixed flow velocity into the GPS set and left no GPS-only set.
  ],
  adsb_core: [
    { name: "ADSB_ENABLE", value: 1 },
    { name: "AVD_ENABLE", value: 1 },
    { name: "AVD_W_DIST_XY", value: 40 },
  ],
  esc_telemetry: [
    { name: "SERVO_BLH_AUTO", value: 1 },
    { name: "SERVO_BLH_MASK", value: 65535 },
    { name: "SERVO_BLH_TRATE", value: 10 },
  ],
};

export const SIK_MODEM_PROFILES: Record<string, string[]> = {
  long_range: ["ATS1=57", "ATS2=64", "ATS3=64", "ATS4=25", "ATS5=33", "ATS8=1", "AT&W"],
  low_latency: ["ATS1=57", "ATS2=128", "ATS3=128", "ATS4=25", "ATS5=50", "ATS8=1", "AT&W"],
  robust: ["ATS1=57", "ATS2=32", "ATS3=32", "ATS4=20", "ATS5=20", "ATS8=1", "AT&W"],
};

export interface RtkProfile {
  id: string;
  name: string;
  host: string;
  port: number;
  mountpoint: string;
  username: string;
  password: string;
  createdAt: string;
  updatedAt: string;
}

/** Redact credentials from RTK profiles. Never expose passwords in API responses. */
export function redactRtkProfile(p: RtkProfile): Omit<RtkProfile, "password"> & { password: "[REDACTED]" } {
  return { ...p, password: "[REDACTED]" as const };
}

/** Redact password from shell command string (e.g. ntrip://user:PASS@host). */

/** Redact RTK/NTRIP state for API response (command may contain password). */
export function redactRtkState(state: typeof rtkNtripState) {
  return { ...state, command: redactCommand(state.command || "") };
}

export async function readRtkProfiles(): Promise<RtkProfile[]> {
  try {
    if (!existsSync(RTK_PROFILE_FILE)) return [];
    const raw = await readFile(RTK_PROFILE_FILE, "utf-8");
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export async function writeRtkProfiles(profiles: RtkProfile[]) {
  mkdirSync(DATA_DIR, { recursive: true });
  await writeFile(RTK_PROFILE_FILE, JSON.stringify(profiles, null, 2), "utf-8");
}

export async function readPluginState(): Promise<Record<string, { enabled: boolean }>> {
  try {
    if (!existsSync(PLUGIN_STATE_FILE)) return {};
    const raw = await readFile(PLUGIN_STATE_FILE, "utf-8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export async function writePluginState(state: Record<string, { enabled: boolean }>) {
  mkdirSync(DATA_DIR, { recursive: true });
  await writeFile(PLUGIN_STATE_FILE, JSON.stringify(state, null, 2), "utf-8");
}

export async function readFirmwareCatalog(): Promise<any[]> {
  try {
    if (!existsSync(FIRMWARE_CATALOG_FILE)) return [];
    const raw = await readFile(FIRMWARE_CATALOG_FILE, "utf-8");
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export async function writeFirmwareCatalog(entries: any[]) {
  mkdirSync(DATA_DIR, { recursive: true });
  await writeFile(FIRMWARE_CATALOG_FILE, JSON.stringify(entries, null, 2), "utf-8");
}

export interface PersistedRuntimeState {
  version: number;
  savedAt: string;
  missionRuns: MissionRunRecord[];
  automationRuns?: AutomationRunRecord[];
  serialPassthroughState?: {
    running: boolean;
    command: string;
    startedAt: string | null;
    message: string;
  };
  rtkNtripState?: {
    running: boolean;
    command: string;
    startedAt: string | null;
    host: string;
    port: number;
    mountpoint: string;
    message: string;
  };
  gpsInjectState?: {
    running: boolean;
    command: string;
    startedAt: string | null;
    profileId: string;
    message: string;
  };
  firmwareState?: {
    busy: boolean;
    progress: number;
    status: "idle" | "running" | "completed" | "failed";
    message: string;
    lastRunAt: string | null;
  };
  calibrationState?: Record<string, { status: "idle" | "running" | "completed" | "failed"; lastRunAt: string | null; message?: string; ack?: number | null }>;
  audioState?: {
    deviceType: "gpio" | "usb" | "buzzer";
    deviceId: string;
    volume: number;
    live: { active: boolean; source: string; startedAt: string | null };
    droneMic: { enabled: boolean; listening: boolean; volume: number; updatedAt: string | null };
    lastTtsAt: string | null;
    lastBuzzerTone: string | null;
  };
  mappingState?: {
    active: boolean;
    framesCaptured: number;
    coveragePercent: number;
    confidence: number;
    trackX: number;
    trackY: number;
    distanceEstimate: number;
    coverageBins: string[];
    trajectory: Array<{ x: number; y: number; t: number; conf: number }>;
    lastFrameAt: string | null;
    lastModelPath: string | null;
    lastModelGeneratedAt: string | null;
  };
}


export const persistRuntimeState = async () => {
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    const payload: PersistedRuntimeState = {
      version: 1,
      savedAt: new Date().toISOString(),
      missionRuns: USE_DB ? missionExecutionService.getAllRuns() : Array.from(missionRuns.values()),
      automationRuns: USE_DB ? automationService.getAllRuns() : Array.from(automationRuns.values()),
      serialPassthroughState: { ...serialPassthroughState },
      rtkNtripState: { ...rtkNtripState },
      gpsInjectState: { ...gpsInjectState },
      firmwareState: { ...firmwareState },
      calibrationState: { ...calibrationState },
      audioState: {
        ...audioState,
        live: { ...audioState.live },
        droneMic: { ...audioState.droneMic },
      },
      mappingState: {
        ...mappingState,
        coverageBins: Array.from(mappingState.coverageBins),
        trajectory: [...mappingState.trajectory],
      },
    };
    await writeFile(RUNTIME_STATE_FILE, JSON.stringify(payload, null, 2), "utf-8");
  } catch (error) {
    console.warn("[runtime-state] failed to persist runtime state:", (error as any)?.message || String(error));
  }
};

export const scheduleRuntimeStatePersist = () => {
  if (runtimeProcs.runtimeStateFlushTimer) {
    clearTimeout(runtimeProcs.runtimeStateFlushTimer);
  }
  runtimeProcs.runtimeStateFlushTimer = setTimeout(() => {
    runtimeProcs.runtimeStateFlushTimer = null;
    void persistRuntimeState();
  }, 250);
};

// Module-level WebSocket broadcast bridge — set inside registerRoutes once the
// `broadcast` closure is created. Used here so module-level helpers (mission
// run writes, autonomous decisions) can emit `mission_updated` etc. without
// having to plumb the closure through every helper.
export const setWsBroadcast = (fn: (type: string, data: any) => void) => {
  runtimeProcs.wsBroadcast = fn;
};
export const getWsBroadcast = () => runtimeProcs.wsBroadcast;

export const setMissionRunRecord = (runId: string, run: MissionRunRecord) => {
  if (USE_DB) {
    const existing = missionExecutionService.getRun(runId);
    if (existing) {
      missionExecutionService.updateRun(runId, run);
    } else {
      missionExecutionService.createRun(run);
    }
  } else {
    missionRuns.set(runId, run);
    pruneMissionRuns();
    scheduleRuntimeStatePersist();
  }
  // Broadcast mission_updated so the GCS dashboard, mission planner, and any
  // remote operator clients see autonomous edits in real time.
  try {
    const r = run as any;
    runtimeProcs.wsBroadcast?.("mission_updated", {
      runId,
      missionId: run.missionId,
      status: run.status,
      progress: r.progress ?? 0,
      currentWaypointIndex: run.currentWaypointIndex ?? null,
      waypointCount: run.waypointCount ?? null,
      droneId: run.droneId ?? null,
      updatedAt: run.updatedAt,
    });
  } catch {}
};

export const getMissionRun = (runId: string): MissionRunRecord | undefined => {
  if (USE_DB) return missionExecutionService.getRun(runId);
  return missionRuns.get(runId);
};

export const ACTIVE_MISSION_RUN_STATUSES: ReadonlySet<MissionRunRecord["status"]> = new Set<MissionRunRecord["status"]>([
  "queued",
  "uploading",
  "arming",
  "starting",
  "running",
]);

/** Every mission run, newest first. */
export const listMissionRuns = (): MissionRunRecord[] => {
  const runs = USE_DB ? missionExecutionService.getAllRuns() : Array.from(missionRuns.values());
  return runs.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
};

/** Finished runs kept in memory and in runtime_state.json (file storage); active runs are always kept. */
export const MISSION_RUN_HISTORY_LIMIT = 500;

const pruneMissionRuns = () => {
  if (missionRuns.size <= MISSION_RUN_HISTORY_LIMIT) return;
  const finished = Array.from(missionRuns.values())
    .filter((r) => !ACTIVE_MISSION_RUN_STATUSES.has(r.status))
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  let excess = missionRuns.size - MISSION_RUN_HISTORY_LIMIT;
  for (const r of finished) {
    if (excess-- <= 0) break;
    missionRuns.delete(r.id);
  }
};

export const setAutomationRun = (runId: string, run: AutomationRunRecord) => {
  if (USE_DB) {
    const existing = automationService.getRun(runId);
    if (existing) automationService.updateRun(runId, run);
    else automationService.createRun(run);
  } else {
    automationRuns.set(runId, run);
    scheduleRuntimeStatePersist();
  }
};

export const getAutomationRuns = (): AutomationRunRecord[] => {
  if (USE_DB) return automationService.getAllRuns();
  return Array.from(automationRuns.values());
};

export const stopMissionRunProgressMonitor = (runId: string) => {
  const existing = missionRunProgressMonitors.get(runId);
  if (existing) {
    clearInterval(existing);
    missionRunProgressMonitors.delete(runId);
  }
};

export const stopAllMissionRunProgressMonitors = () => {
  Array.from(missionRunProgressMonitors.values()).forEach((timer) => {
    clearInterval(timer);
  });
  missionRunProgressMonitors.clear();
};

export const loadRuntimeState = async () => {
  try {
    await loadSessionsAtStartup();

    if (!existsSync(RUNTIME_STATE_FILE) && !USE_DB) return;
    if (USE_DB) {
      missionExecutionService.recoverInterruptedRuns();
      const automationRunsFromDb = automationService.getAllRuns();
      automationRuns.clear();
      for (const run of automationRunsFromDb) {
        automationRuns.set(run.id, run);
      }
    }
    if (!existsSync(RUNTIME_STATE_FILE)) return;
    const raw = await readFile(RUNTIME_STATE_FILE, "utf-8");
    const parsed = JSON.parse(raw) as Partial<PersistedRuntimeState>;
    const runs = USE_DB ? [] : (Array.isArray(parsed?.missionRuns) ? parsed.missionRuns : []);
    const automation = USE_DB ? [] : (Array.isArray(parsed?.automationRuns) ? parsed.automationRuns : []);

    const restartedAt = new Date().toISOString();
    for (const run of runs) {
      if (!run || typeof run !== "object") continue;
      const runId = String((run as any).id || "").trim();
      if (!runId) continue;
      const normalized: MissionRunRecord = {
        id: runId,
        missionId: String((run as any).missionId || ""),
        status: (run as any).status || "failed",
        error: (run as any).error ?? null,
        createdAt: String((run as any).createdAt || restartedAt),
        updatedAt: String((run as any).updatedAt || restartedAt),
        connectionString: String((run as any).connectionString || ""),
        commandIds: Array.isArray((run as any).commandIds) ? (run as any).commandIds.map((id: any) => String(id)) : [],
        expectedCompletionAt: (run as any).expectedCompletionAt ?? null,
        completedAt: (run as any).completedAt ?? null,
        completionSource: (run as any).completionSource,
        waypointCount: Number.isFinite(Number((run as any).waypointCount)) ? Number((run as any).waypointCount) : null,
        currentWaypointIndex: Number.isFinite(Number((run as any).currentWaypointIndex)) ? Number((run as any).currentWaypointIndex) : null,
        progressUpdatedAt: (run as any).progressUpdatedAt ?? null,
        droneId: (run as any).droneId != null ? String((run as any).droneId) : null,
      };

      if (["uploading", "arming", "starting", "running", "queued"].includes(normalized.status)) {
        normalized.status = "failed";
        normalized.error = normalized.error || "Mission run interrupted by server restart";
        normalized.updatedAt = restartedAt;
      }

      missionRuns.set(runId, normalized);
    }

    if (!USE_DB) {
      automationRuns.clear();
      for (const run of automation) {
        if (!run || typeof run !== "object") continue;
        const runId = String((run as any).id || "").trim();
        if (!runId) continue;
        // Nothing survives a restart: a run that was queued or running is not any more.
        const interrupted = ["queued", "running"].includes(String((run as any).status || ""));
        automationRuns.set(runId, {
          id: runId,
          scriptId: String((run as any).scriptId || ""),
          scriptName: String((run as any).scriptName || ""),
          trigger: String((run as any).trigger || "manual"),
          reason: String((run as any).reason || ""),
          status: interrupted ? "failed" : (run as any).status || "failed",
          error: interrupted ? (run as any).error || "Automation run interrupted by server restart" : (run as any).error ?? null,
          result: (run as any).result ?? null,
          createdAt: String((run as any).createdAt || restartedAt),
          updatedAt: String((run as any).updatedAt || restartedAt),
          commandId: (run as any).commandId ?? null,
          requestedBy: {
            userId: String((run as any)?.requestedBy?.userId || ""),
            role: String((run as any)?.requestedBy?.role || "viewer"),
            name: String((run as any)?.requestedBy?.name || "User"),
          },
        });
      }
    }

    if (parsed?.serialPassthroughState) Object.assign(serialPassthroughState, parsed.serialPassthroughState);
    if (parsed?.rtkNtripState) Object.assign(rtkNtripState, parsed.rtkNtripState);
    if (parsed?.gpsInjectState) Object.assign(gpsInjectState, parsed.gpsInjectState);
    rtkNtripState.command = redactCommand(String(rtkNtripState.command || ""));
    gpsInjectState.command = redactCommand(String(gpsInjectState.command || ""));
    // No child process survives a restart: what was "running" is not running now.
    for (const st of [serialPassthroughState, rtkNtripState, gpsInjectState]) {
      if (st.running) {
        st.running = false;
        st.message = "Stopped (server restarted)";
      }
    }
    if (parsed?.firmwareState) Object.assign(firmwareState, parsed.firmwareState);
    if (firmwareState.busy || firmwareState.status === "running") {
      // A flash interrupted by a restart left busy=true, and every later flash
      // or recovery answered 409 "already running" until the file was edited.
      firmwareState.busy = false;
      firmwareState.status = "failed";
      firmwareState.message = "Interrupted by a server restart. Check the flight controller before flying, and flash again if needed.";
    }
    if (parsed?.calibrationState && typeof parsed.calibrationState === "object") {
      Object.assign(calibrationState, parsed.calibrationState);
    }
    if (parsed?.audioState) {
      Object.assign(audioState, parsed.audioState, {
        live: { ...audioState.live, ...(parsed.audioState.live || {}) },
        droneMic: { ...audioState.droneMic, ...(parsed.audioState.droneMic || {}) },
      });
    }
    if (parsed?.mappingState) {
      Object.assign(mappingState, parsed.mappingState);
      mappingState.coverageBins = new Set(Array.isArray(parsed.mappingState.coverageBins) ? parsed.mappingState.coverageBins : []);
      mappingState.trajectory = Array.isArray(parsed.mappingState.trajectory) ? parsed.mappingState.trajectory : [];
    }

    if (USE_DB) {
      const s = mapping3DService.getSession();
      if (s) {
        mappingState.active = s.active;
        mappingState.framesCaptured = s.framesCaptured;
        mappingState.coveragePercent = s.coveragePercent;
        mappingState.confidence = s.confidence;
        mappingState.trackX = s.trackX;
        mappingState.trackY = s.trackY;
        mappingState.distanceEstimate = s.distanceEstimate;
        mappingState.coverageBins = new Set(s.coverageBins || []);
        mappingState.trajectory = s.trajectory || [];
        mappingState.lastFrameAt = s.lastFrameAt;
      }
      const latest = mapping3DService.getLatestModel();
      if (latest) {
        mappingState.lastModelPath = latest.jsonPath;
        mappingState.lastModelGeneratedAt = latest.generatedAt || latest.createdAt;
      }
    }
  } catch (error) {
    console.warn("[runtime-state] failed to load runtime state:", (error as any)?.message || String(error));
  }
};

// Generate a cryptographically secure random token
export function generateSessionToken(): string {
  return randomBytes(32).toString('hex'); // 64 hex chars, 256 bits of entropy
}

export function requirePermissionForWrites(permission: PermissionId) {
  const writeMethods = new Set(["POST", "PUT", "PATCH", "DELETE"]);
  return (req: any, res: any, next: any) => {
    if (!writeMethods.has(String(req.method || "GET").toUpperCase())) {
      return next();
    }
    return requirePermission(permission)(req, res, next);
  };
}

export interface AirspaceZone {
  id: string;
  name: string;
  type: "circle" | "polygon" | "custom";
  enabled?: boolean;
  action?: "rtl" | "land" | "hover" | "warn";
  center?: { lat: number; lng: number };
  radius?: number;
  points?: { lat: number; lng: number }[];
  altMin?: number;
  altMax?: number;
  active?: boolean;
  source?: string;
  description?: string;
  effectiveDate?: string | null;
  expirationDate?: string | null;
}

export const RESTRICTED_MATCH = /(restrict|prohibit|danger|tfr|temporary flight restriction|no[-\s]?fly)/i;

export function safeNumber(input: unknown): number | null {
  const v = Number(input);
  return Number.isFinite(v) ? v : null;
}

export function buildBoundingBoxFromCenter(lat: number, lng: number, radiusMeters: number) {
  const latDelta = radiusMeters / 111320;
  const lngDelta = radiusMeters / (111320 * Math.cos((lat * Math.PI) / 180));
  const minLat = lat - latDelta;
  const maxLat = lat + latDelta;
  const minLng = lng - lngDelta;
  const maxLng = lng + lngDelta;
  return { minLng, minLat, maxLng, maxLat };
}

export function parseBboxParam(raw: string | undefined | null) {
  if (!raw) return null;
  const parts = raw.split(",").map((p) => Number(p.trim()));
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return null;
  return { minLng: parts[0], minLat: parts[1], maxLng: parts[2], maxLat: parts[3] };
}

export function zoneBbox(points: { lat: number; lng: number }[]) {
  let minLat = Number.POSITIVE_INFINITY;
  let minLng = Number.POSITIVE_INFINITY;
  let maxLat = Number.NEGATIVE_INFINITY;
  let maxLng = Number.NEGATIVE_INFINITY;
  for (const p of points) {
    minLat = Math.min(minLat, p.lat);
    minLng = Math.min(minLng, p.lng);
    maxLat = Math.max(maxLat, p.lat);
    maxLng = Math.max(maxLng, p.lng);
  }
  return { minLng, minLat, maxLng, maxLat };
}

export function bboxesOverlap(a: { minLng: number; minLat: number; maxLng: number; maxLat: number }, b: { minLng: number; minLat: number; maxLng: number; maxLat: number }) {
  return !(a.maxLng < b.minLng || a.minLng > b.maxLng || a.maxLat < b.minLat || a.minLat > b.maxLat);
}

export function generateCirclePoints(lat: number, lng: number, radiusNm: number): { lat: number; lng: number }[] {
  const radiusDeg = (radiusNm * 1.852) / 111.32;
  const points: { lat: number; lng: number }[] = [];
  for (let i = 0; i < 32; i++) {
    const angle = (i / 32) * 2 * Math.PI;
    points.push({
      lat: lat + radiusDeg * Math.sin(angle),
      lng: lng + (radiusDeg * Math.cos(angle)) / Math.cos(lat * Math.PI / 180),
    });
  }
  return points;
}

export function normalizeStaticGeoJsonToZones(raw: any, labelPrefix: string): AirspaceZone[] {
  const features = Array.isArray(raw?.features) ? raw.features : [];
  const zones: AirspaceZone[] = [];

  const addPolygon = (id: string, name: string, coords: any[]) => {
    const points = coords
      .map((coord: any) => {
        if (!Array.isArray(coord) || coord.length < 2) return null;
        const lng = safeNumber(coord[0]);
        const lat = safeNumber(coord[1]);
        if (lat == null || lng == null) return null;
        return { lat, lng };
      })
      .filter((p): p is { lat: number; lng: number } => Boolean(p));
    if (points.length < 3) return;
    zones.push({
      id,
      name,
      type: "polygon",
      enabled: true,
      action: "warn",
      points,
    });
  };

  for (let i = 0; i < features.length; i++) {
    const feature = features[i];
    const props = feature?.properties || {};
    const id = String(props.FAA_ID || props.notamId || props.OBJECTID || feature?.id || `${labelPrefix}-${i + 1}`);
    const name = `${labelPrefix}: ${String(props.Facility || props.Base || props.NAME || props.title || props.TITLE || "Restricted Area")}`;
    const geom = feature?.geometry;
    if (!geom) continue;

    if (geom.type === "Polygon" && Array.isArray(geom.coordinates?.[0])) {
      addPolygon(id, name, geom.coordinates[0]);
    } else if (geom.type === "MultiPolygon" && Array.isArray(geom.coordinates)) {
      // Every part, not only the first: a restriction can be several areas.
      geom.coordinates.forEach((poly: any, part: number) => {
        if (Array.isArray(poly?.[0])) addPolygon(part === 0 ? id : `${id}#${part + 1}`, name, poly[0]);
      });
    }
  }

  return zones;
}

export function normalizeRestrictedZonesFromProvider(raw: any): AirspaceZone[] {
  const container = raw?.items || raw?.results || raw?.features || raw?.data || [];
  const source = Array.isArray(container) ? container : [];
  const zones: AirspaceZone[] = [];

  const pushPolygon = (id: string, name: string, coords: any) => {
    if (!Array.isArray(coords) || coords.length < 3) return;
    const points = coords
      .map((c: any) => {
        if (!Array.isArray(c) || c.length < 2) return null;
        const lng = safeNumber(c[0]);
        const lat = safeNumber(c[1]);
        if (lat == null || lng == null) return null;
        return { lat, lng };
      })
      .filter(Boolean) as { lat: number; lng: number }[];
    if (points.length < 3) return;
    zones.push({
      id,
      name,
      type: "polygon",
      enabled: true,
      action: "warn",
      points,
    });
  };

  for (const entry of source) {
    const base = entry?.properties ? { ...entry, ...entry.properties } : entry || {};
    const id = String(base.id || base._id || base.uuid || `airspace-${zones.length + 1}`);
    const name = String(base.name || base.title || base.designator || "Restricted Airspace");
    const typeString = String(
      base.type ||
        base.airspaceType ||
        base.category ||
        base.class ||
        base.classification ||
        "",
    );
    const sourceText = `${name} ${typeString}`;
    if (!RESTRICTED_MATCH.test(sourceText)) {
      continue;
    }

    const geometry = entry?.geometry || base?.geometry || null;
    const geoType = geometry?.type;
    const coordinates = geometry?.coordinates;

    if (geoType === "Polygon" && Array.isArray(coordinates) && coordinates[0]) {
      pushPolygon(id, name, coordinates[0]);
      continue;
    }

    if (geoType === "MultiPolygon" && Array.isArray(coordinates) && coordinates[0]?.[0]) {
      // Every part, not only the first (as normalizeStaticGeoJsonToZones does).
      coordinates.forEach((poly: any, part: number) => {
        if (Array.isArray(poly?.[0])) pushPolygon(part === 0 ? id : `${id}#${part + 1}`, name, poly[0]);
      });
      continue;
    }

    const centerLat = safeNumber(base.lat ?? base.latitude ?? base.center?.lat ?? base.center?.latitude);
    const centerLng = safeNumber(base.lng ?? base.lon ?? base.longitude ?? base.center?.lng ?? base.center?.longitude);
    const radius = safeNumber(base.radius ?? base.radiusMeters ?? base.dist ?? base.distance);

    if (centerLat != null && centerLng != null && radius != null && radius > 0) {
      zones.push({
        id,
        name,
        type: "circle",
        enabled: true,
        action: "warn",
        center: { lat: centerLat, lng: centerLng },
        radius,
      });
    }
  }

  return zones;
}

export function toRadians(deg: number) {
  return (deg * Math.PI) / 180;
}

export function haversineDistanceMeters(a: { lat: number; lng: number }, b: { lat: number; lng: number }) {
  const earthRadiusM = 6371000;
  const dLat = toRadians(b.lat - a.lat);
  const dLng = toRadians(b.lng - a.lng);
  const lat1 = toRadians(a.lat);
  const lat2 = toRadians(b.lat);
  const h =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.sin(dLng / 2) * Math.sin(dLng / 2) * Math.cos(lat1) * Math.cos(lat2);
  return earthRadiusM * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

export function pointInPolygon(
  point: { lat: number; lng: number },
  polygon: Array<{ lat: number; lng: number }>,
) {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const xi = polygon[i].lng;
    const yi = polygon[i].lat;
    const xj = polygon[j].lng;
    const yj = polygon[j].lat;
    const intersects =
      yi > point.lat !== yj > point.lat &&
      point.lng < ((xj - xi) * (point.lat - yi)) / (yj - yi + Number.EPSILON) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

export function orientation(a: { lat: number; lng: number }, b: { lat: number; lng: number }, c: { lat: number; lng: number }) {
  const value = (b.lng - a.lng) * (c.lat - b.lat) - (b.lat - a.lat) * (c.lng - b.lng);
  if (Math.abs(value) < 1e-12) return 0;
  return value > 0 ? 1 : 2;
}

export function onSegment(a: { lat: number; lng: number }, b: { lat: number; lng: number }, c: { lat: number; lng: number }) {
  return (
    Math.min(a.lng, c.lng) <= b.lng &&
    b.lng <= Math.max(a.lng, c.lng) &&
    Math.min(a.lat, c.lat) <= b.lat &&
    b.lat <= Math.max(a.lat, c.lat)
  );
}

export function segmentsIntersect(
  p1: { lat: number; lng: number },
  q1: { lat: number; lng: number },
  p2: { lat: number; lng: number },
  q2: { lat: number; lng: number },
) {
  const o1 = orientation(p1, q1, p2);
  const o2 = orientation(p1, q1, q2);
  const o3 = orientation(p2, q2, p1);
  const o4 = orientation(p2, q2, q1);

  if (o1 !== o2 && o3 !== o4) return true;
  if (o1 === 0 && onSegment(p1, p2, q1)) return true;
  if (o2 === 0 && onSegment(p1, q2, q1)) return true;
  if (o3 === 0 && onSegment(p2, p1, q2)) return true;
  if (o4 === 0 && onSegment(p2, q1, q2)) return true;
  return false;
}

export function segmentIntersectsPolygon(
  a: { lat: number; lng: number },
  b: { lat: number; lng: number },
  polygon: Array<{ lat: number; lng: number }>,
) {
  if (pointInPolygon(a, polygon) || pointInPolygon(b, polygon)) return true;
  for (let i = 0; i < polygon.length; i++) {
    const p1 = polygon[i];
    const p2 = polygon[(i + 1) % polygon.length];
    if (segmentsIntersect(a, b, p1, p2)) return true;
  }
  return false;
}

export function segmentIntersectsCircle(
  a: { lat: number; lng: number },
  b: { lat: number; lng: number },
  center: { lat: number; lng: number },
  radiusMeters: number,
) {
  const earthRadiusM = 6371000;
  const toLocal = (p: { lat: number; lng: number }) => ({
    x: toRadians(p.lng - center.lng) * earthRadiusM * Math.cos(toRadians(center.lat)),
    y: toRadians(p.lat - center.lat) * earthRadiusM,
  });

  const ap = toLocal(a);
  const bp = toLocal(b);
  const abx = bp.x - ap.x;
  const aby = bp.y - ap.y;
  const ab2 = abx * abx + aby * aby;
  if (ab2 === 0) {
    const d2 = ap.x * ap.x + ap.y * ap.y;
    return d2 <= radiusMeters * radiusMeters;
  }
  const t = Math.max(0, Math.min(1, ((-ap.x) * abx + (-ap.y) * aby) / ab2));
  const closestX = ap.x + t * abx;
  const closestY = ap.y + t * aby;
  const d2 = closestX * closestX + closestY * closestY;
  return d2 <= radiusMeters * radiusMeters;
}

export function missionSegmentsIntersectZones(
  waypoints: Array<{ latitude: number; longitude: number }>,
  zones: AirspaceZone[],
) {
  const blockers: AirspaceZone[] = [];
  if (waypoints.length === 0 || zones.length === 0) return blockers;

  // One waypoint is a zero-length segment (a point), so a one-waypoint mission
  // inside a zone is caught too.
  const route = waypoints.length === 1 ? [waypoints[0], waypoints[0]] : waypoints;
  const segments = route.slice(0, -1).map((wp, i) => ({
    a: { lat: Number(wp.latitude), lng: Number(wp.longitude) },
    b: { lat: Number(route[i + 1].latitude), lng: Number(route[i + 1].longitude) },
  }));

  for (const zone of zones) {
    const points = Array.isArray(zone.points) ? zone.points : [];
    const zoneEnabled = zone.enabled !== false;
    if (!zoneEnabled) continue;

    const intersects = segments.some((segment) => {
      if (zone.type === "circle" && zone.center && Number.isFinite(Number(zone.radius))) {
        return segmentIntersectsCircle(segment.a, segment.b, zone.center, Number(zone.radius || 0));
      }
      if ((zone.type === "polygon" || zone.type === "custom") && points.length >= 3) {
        return segmentIntersectsPolygon(segment.a, segment.b, points);
      }
      if (points.length >= 3) {
        return segmentIntersectsPolygon(segment.a, segment.b, points);
      }
      return false;
    });

    if (intersects) blockers.push(zone);
  }

  return blockers;
}

// Types used by the route closures (formerly local to registerRoutes).
export interface ClientInfo {
  ws: WebSocket;
  userId: string | null;
  session: ServerSession | null;
  authenticated: boolean;
  authDeadlineTimer: NodeJS.Timeout | null;
  sessionToken?: string | null;
  /** PROD-WS: false after a ping until the pong arrives; a socket still false at the next ping is dropped. */
  isAlive?: boolean;
  /** Remote address of the TCP connection (not X-Forwarded-For). */
  address?: string;
}

export type DebugEventLevel = "info" | "warn" | "error" | "success";

export interface DebugEvent {
  id: string;
  timestamp: string;
  level: DebugEventLevel;
  source: string;
  message: string;
  details?: any;
}

export type AdminUserGroup = {
  id: string;
  name: string;
  memberIds: string[];
  defaultRole?: "admin" | "operator" | "viewer";
  createdAt: string;
  createdBy: string;
};
