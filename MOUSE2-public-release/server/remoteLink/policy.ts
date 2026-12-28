import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import path from "path";
import type { ChildProcess } from "child_process";
import { resolveDataDir } from "../dataDir";
import { mavlinkSigningStore } from "../mavlinkSigningStore";
import { localConnectionString } from "./relayHub";
import type { PublicDevice } from "./deviceStore";

/**
 * Remote-link policy (REMOTE-LINK-POLICY, owner decision 2026-12-08).
 *
 * Three protections for drones on the remote link; an admin may switch each
 * off, but at least one always stays on. All three are on by default.
 *
 *  - requireSigning: the drone's relay link must have a per-drone MAVLink
 *    signing key in the server's key store. Without one, only setup runs on
 *    that link (see SETUP_SCRIPTS), so the key can be provisioned through the
 *    relay.
 *  - requireGcsFailsafe: the vehicle's GCS-failsafe parameter must be on
 *    (ArduPilot FS_GCS_ENABLE, ArduPlane FS_GCS_ENABL, PX4 NAV_DLL_ACT; the
 *    autopilot is taken from the heartbeat). safeSpawn is synchronous, so the
 *    checker (policyChecker.ts) keeps a per-device verdict here.
 *  - shortCodes: enrollment codes last 5 minutes at most, and device
 *    credentials must rotate after 30 days (7 days of grace, then refused).
 *
 * A restricted drone is not flown: every bridge on its link is refused in
 * safeSpawn except setup (signing, parameters, identification) and recovery
 * commands that only ever bring the vehicle down or keep it where it is (RTL,
 * LAND, hold/loiter modes, disarm, the disarmed check): a drone that is already
 * flying when it becomes restricted can still be brought back, and the
 * geofence enforcer's RTL/LAND still reach it. The telemetry stream is refused.
 */

export const POLICY_KEYS = ["requireSigning", "requireGcsFailsafe", "shortCodes"] as const;
export type PolicyKey = (typeof POLICY_KEYS)[number];

export interface RemoteLinkPolicy {
  requireSigning: boolean;
  requireGcsFailsafe: boolean;
  shortCodes: boolean;
  updatedAt: string | null;
  updatedBy: string | null;
}

/** Enrollment-code validity while shortCodes is on (minutes; also the longest allowed). */
export const SHORT_CODE_TTL_MIN = 5;
const DAY_MS = 24 * 3600_000;
/** shortCodes: a credential older than this must rotate... */
export const CREDENTIAL_ROTATE_AFTER_MS = 30 * DAY_MS;
/** ...and is refused this long after that, until an admin re-enrolls the drone. */
export const CREDENTIAL_GRACE_MS = 7 * DAY_MS;

export class PolicyError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

const POLICY_FILE = "remote_link_policy.json";

function defaults(): RemoteLinkPolicy {
  return { requireSigning: true, requireGcsFailsafe: true, shortCodes: true, updatedAt: null, updatedBy: null };
}

export class RemoteLinkPolicyStore {
  readonly file: string;
  private cached: RemoteLinkPolicy | null = null;

  constructor(readonly dir: string, private readonly now: () => number = Date.now) {
    this.file = path.join(dir, POLICY_FILE);
  }

  /** The policy. A missing file is the default (all on); a damaged one is too (fail closed). */
  get(): RemoteLinkPolicy {
    if (this.cached) return { ...this.cached };
    let p = defaults();
    if (existsSync(this.file)) {
      try {
        const raw = JSON.parse(readFileSync(this.file, "utf8"));
        const read = {
          requireSigning: raw?.requireSigning,
          requireGcsFailsafe: raw?.requireGcsFailsafe,
          shortCodes: raw?.shortCodes,
        };
        if (!POLICY_KEYS.every((k) => typeof read[k] === "boolean")) throw new Error("unknown format");
        if (!POLICY_KEYS.some((k) => read[k])) throw new Error("every protection is off, which is not allowed");
        p = { ...(read as Record<PolicyKey, boolean>), updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : null, updatedBy: typeof raw.updatedBy === "string" ? raw.updatedBy : null };
      } catch (err: any) {
        console.error(`[remote-link] CRITICAL: ${this.file} cannot be used (${err?.message || err}); every remote-link protection is on until it is saved again`);
        p = defaults();
      }
    }
    this.cached = p;
    return { ...p };
  }

  /**
   * Change some protections. Refuses (400) a body with unknown or non-boolean
   * values and any change that would leave every protection off. Returns the
   * new policy and the keys that changed.
   */
  update(patch: unknown, actor: string): { policy: RemoteLinkPolicy; changed: PolicyKey[] } {
    if (typeof patch !== "object" || patch === null || Array.isArray(patch)) throw new PolicyError("A JSON object is required");
    const body = patch as Record<string, unknown>;
    for (const k of Object.keys(body)) {
      if (!(POLICY_KEYS as readonly string[]).includes(k)) throw new PolicyError(`Unknown setting: ${k}`);
      if (typeof body[k] !== "boolean") throw new PolicyError(`${k} must be true or false`);
    }
    const cur = this.get();
    const next: RemoteLinkPolicy = { ...cur };
    for (const k of POLICY_KEYS) if (k in body) next[k] = body[k] as boolean;
    if (!POLICY_KEYS.some((k) => next[k])) {
      throw new PolicyError("At least one remote-link protection must stay on (signing, GCS failsafe or short-lived codes)");
    }
    const changed = POLICY_KEYS.filter((k) => next[k] !== cur[k]);
    if (changed.length === 0) return { policy: cur, changed };
    next.updatedAt = new Date(this.now()).toISOString();
    next.updatedBy = actor;
    mkdirSync(this.dir, { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(next, null, 2), { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, this.file);
    try {
      chmodSync(this.file, 0o600);
    } catch {
      /* not supported on this filesystem */
    }
    this.cached = next;
    return { policy: { ...next }, changed };
  }
}

let policyStore: RemoteLinkPolicyStore | null = null;

/** The server's policy, under the current DATA_DIR. */
export function remoteLinkPolicyStore(): RemoteLinkPolicyStore {
  const dir = resolveDataDir();
  if (!policyStore || policyStore.dir !== dir) policyStore = new RemoteLinkPolicyStore(dir);
  return policyStore;
}

export function remoteLinkPolicy(): RemoteLinkPolicy {
  return remoteLinkPolicyStore().get();
}

/** Longest age of a device credential before authentication is refused (null: no limit). */
export function maxCredentialAgeMs(policy: RemoteLinkPolicy = remoteLinkPolicy()): number | null {
  return policy.shortCodes ? CREDENTIAL_ROTATE_AFTER_MS + CREDENTIAL_GRACE_MS : null;
}

/** True when the device must rotate its credential now (shortCodes on, older than 30 days). */
export function rotationRequired(credentialAgeMs: number | null, policy: RemoteLinkPolicy = remoteLinkPolicy()): boolean {
  return policy.shortCodes && credentialAgeMs !== null && credentialAgeMs > CREDENTIAL_ROTATE_AFTER_MS;
}

// -- GCS failsafe verdicts (written by policyChecker.ts) -------------------------------

export type FailsafeState = "checking" | "ok" | "blocked";

export interface FailsafeStatus {
  state: FailsafeState;
  reason: string;
  checkedAt: string | null;
  /** "ardupilot" | "px4" | "generic" from the heartbeat, when known. */
  autopilot: string | null;
  param: string | null;
  value: number | null;
}

const failsafe = new Map<string, FailsafeStatus>();

const NOT_CHECKED: FailsafeStatus = {
  state: "checking",
  reason: "Not checked yet: waiting for the drone to connect so its GCS failsafe can be read",
  checkedAt: null,
  autopilot: null,
  param: null,
  value: null,
};

export function failsafeStatus(deviceId: string): FailsafeStatus {
  return { ...(failsafe.get(deviceId) ?? NOT_CHECKED) };
}

export function setFailsafeStatus(deviceId: string, status: FailsafeStatus): void {
  failsafe.set(deviceId, { ...status });
}

export function clearFailsafeStatus(deviceId?: string): void {
  if (deviceId === undefined) failsafe.clear();
  else failsafe.delete(deviceId);
}

/** Parameters whose write re-checks the GCS failsafe on that link. */
export const FAILSAFE_PARAMS = new Set(["FS_GCS_ENABLE", "FS_GCS_ENABL", "NAV_DLL_ACT"]);

type RecheckHandler = (deviceId: string, why: string) => void;
let recheck: RecheckHandler | null = null;

/** Installed by policyChecker.ts (kept apart so this module never imports bridge.ts). */
export function setFailsafeRecheckHandler(fn: RecheckHandler | null): void {
  recheck = fn;
}

// -- signing ---------------------------------------------------------------------------

export function signingStatus(localPort: number): { ok: boolean; reason: string } {
  const link = localConnectionString(localPort);
  try {
    const e = mavlinkSigningStore().entryFor(link);
    if (e?.hasKey) return { ok: true, reason: "" };
    return {
      ok: false,
      reason: `no per-drone MAVLink signing key for ${link}: provision one in Settings > Network > MAVLink signing keys (it is sent to the drone through the relay, which is TLS)`,
    };
  } catch (err: any) {
    return { ok: false, reason: `the MAVLink signing key store cannot be read (${err?.message || err})` };
  }
}

// -- restriction -------------------------------------------------------------------------

export interface DevicePolicyStatus {
  restricted: boolean;
  reasons: string[];
  signing: { required: boolean; ok: boolean; reason: string };
  gcsFailsafe: { required: boolean } & FailsafeStatus;
  credential: { issuedAt: string; ageDays: number; rotationRequired: boolean; expiresAt: string | null };
}

/** Why a device's drone is restricted now (empty: it is not). */
export function restrictionReasons(device: Pick<PublicDevice, "id" | "localPort">, policy: RemoteLinkPolicy = remoteLinkPolicy()): string[] {
  const reasons: string[] = [];
  if (policy.requireSigning) {
    const s = signingStatus(device.localPort);
    if (!s.ok) reasons.push(`signing required: ${s.reason}`);
  }
  if (policy.requireGcsFailsafe) {
    const f = failsafeStatus(device.id);
    if (f.state !== "ok") reasons.push(`GCS failsafe required: ${f.reason}`);
  }
  return reasons;
}

export function devicePolicyStatus(device: PublicDevice, now = Date.now(), policy: RemoteLinkPolicy = remoteLinkPolicy()): DevicePolicyStatus {
  const s = signingStatus(device.localPort);
  const issued = Date.parse(device.credentialIssuedAt);
  const age = now - issued;
  return {
    restricted: restrictionReasons(device, policy).length > 0,
    reasons: restrictionReasons(device, policy),
    signing: { required: policy.requireSigning, ok: s.ok, reason: s.reason },
    gcsFailsafe: { required: policy.requireGcsFailsafe, ...failsafeStatus(device.id) },
    credential: {
      issuedAt: device.credentialIssuedAt,
      ageDays: Math.floor(age / DAY_MS),
      rotationRequired: rotationRequired(age, policy),
      expiresAt: policy.shortCodes ? new Date(issued + CREDENTIAL_ROTATE_AFTER_MS + CREDENTIAL_GRACE_MS).toISOString() : null,
    },
  };
}

// -- the safeSpawn hook ----------------------------------------------------------------

const SIGNING_SCRIPT = "mavlink_signing.py";
const PARAMS_SCRIPT = "mavlink_params.py";
const INSPECTOR_SCRIPT = "mavlink_inspector.py";
const CONTROL_SCRIPT = "mavlink_vehicle_control.py";
/** vehicle_control actions a restricted drone still gets: they only bring it down, hold it, or read. */
const RECOVERY_ACTIONS = new Set(["rtl", "land", "hold", "disarm", "require_disarmed"]);
/**
 * Modes a restricted drone may still be put in (set_mode): the same list as
 * commandLease.ts SAFE_MODES (a test keeps them equal; importing it here would
 * pull the routes into bridge.ts's imports).
 */
export const RECOVERY_MODES = new Set(["LAND", "RTL", "SMART_RTL", "BRAKE", "LOITER", "HOLD", "QLAND", "QRTL", "QLOITER", "AUTO.LAND", "AUTO.RTL", "AUTO.LOITER"]);

function argValue(args: readonly string[], flag: string): string | null {
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i]);
    if (a === flag && i + 1 < args.length) return String(args[i + 1]);
    if (a.startsWith(`${flag}=`)) return a.slice(flag.length + 1);
  }
  return null;
}

/** Setup and recovery bridges, allowed on a restricted link. */
export function allowedWhileRestricted(args: readonly string[]): boolean {
  const script = path.basename(String(args[0] ?? ""));
  if (script === SIGNING_SCRIPT || script === PARAMS_SCRIPT || script === INSPECTOR_SCRIPT) return true;
  if (script === CONTROL_SCRIPT && String(args[1] ?? "") === "action") {
    const action = String(argValue(args, "--action") ?? "").trim().toLowerCase();
    if (action === "set_mode") return RECOVERY_MODES.has(String(argValue(args, "--mode") ?? "").trim().toUpperCase());
    return RECOVERY_ACTIONS.has(action);
  }
  return false;
}

/** The loopback TCP port a (validated) connection string names, or null. */
export function loopbackTcpPort(connection: string | null): number | null {
  const m = /^tcp:(127\.0\.0\.1|localhost):([0-9]{1,5})$/.exec(String(connection ?? "").trim());
  return m ? Number(m[2]) : null;
}

export { argValue };

export interface SpawnGate {
  /** Refuse the spawn with this message. */
  refuse?: string;
  /** Called with the child when it is spawned. */
  onSpawn?: (child: ChildProcess) => void;
}

/**
 * What safeSpawn does with a bridge on `device`'s relay link (args already
 * validated, before any link-share redirection). Null: nothing to do.
 * index.ts's remoteLinkSpawnGate finds the device.
 */
export function spawnGateFor(device: Pick<PublicDevice, "id" | "droneId" | "localPort">, args: readonly string[]): SpawnGate | null {
  const policy = remoteLinkPolicy();
  const gate: SpawnGate = {};
  const script = path.basename(String(args[0] ?? ""));
  const sub = String(args[1] ?? "");
  if (script === PARAMS_SCRIPT && (sub === "import" || (sub === "set" && FAILSAFE_PARAMS.has(String(argValue(args, "--name") ?? "").toUpperCase())))) {
    // A write that may change the GCS failsafe: read it again once the write is done.
    gate.onSpawn = (child) => child.once("close", () => recheck?.(device.id, "a GCS-failsafe parameter was written"));
  }
  const reasons = restrictionReasons(device, policy);
  if (reasons.length && !allowedWhileRestricted(args)) {
    gate.refuse =
      `Drone ${device.droneId} (remote link ${localConnectionString(device.localPort)}) is restricted by the remote-link policy: ${reasons.join("; ")}. ` +
      "Until that is fixed only setup (MAVLink signing, parameters, identification) and recovery commands (RTL, land, hold/loiter, disarm) run on this link.";
  }
  return gate.refuse || gate.onSpawn ? gate : null;
}

/** Test seam. */
export function __resetRemoteLinkPolicyForTests(): void {
  policyStore = null;
  failsafe.clear();
}
