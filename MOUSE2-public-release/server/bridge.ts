import {
  spawn as nodeSpawn,
  type ChildProcess,
  type ChildProcessWithoutNullStreams,
  type SpawnOptions,
  type SpawnOptionsWithoutStdio,
} from "child_process";
import path from "path";
import { EventEmitter } from "events";
import { PassThrough, Writable } from "stream";
import { validateConnectionArgs, ConnectionStringError } from "./mavlinkConnection";
import { redirectToShare } from "./linkShareRegistry";
import { GLOBAL_KEY_ENV, mavlinkSigningStore } from "./mavlinkSigningStore";
import { remoteLinkSpawnGate } from "./remoteLink";

/**
 * Kill deadlines for one-shot pymavlink bridges (RI-R1). A hung bridge used to
 * hold the HTTP request open forever. Long-running or interactive scripts
 * (firmware flashing, dataflash download, calibration, NTRIP, BME688 monitor)
 * are deliberately absent: they must not be killed by a generic timer.
 */
export const BRIDGE_TIMEOUTS_MS: Record<string, number> = {
  "mavlink_vehicle_control.py": 60_000,
  "mavlink_mission.py": 120_000,
  "mavlink_retrace_mission.py": 150_000,
  "mavlink_fence.py": 90_000,
  "mavlink_rally.py": 60_000,
  "mavlink_params.py": 180_000,
  "mavlink_gps_denied.py": 90_000,
  "mavlink_airframe.py": 180_000,
  "mavlink_signing.py": 120_000,
  // Writes EXIF into a folder of images: long, but it must end (PROD-PROC).
  "mavlink_geotag.py": 900_000,
};

/**
 * Deadlines for one sub-command of a script whose other sub-commands are
 * long-running (dataflash `download` streams a whole log and stays untimed).
 * Keyed "<script> <sub-command>".
 */
export const BRIDGE_SUBCOMMAND_TIMEOUTS_MS: Record<string, number> = {
  "mavlink_dataflash.py analyze": 600_000,
};

/** Long-lived sub-commands of otherwise one-shot scripts; they manage their own lifetime. */
const LONG_LIVED_SUBCOMMANDS = new Set(["manual-session"]);

export function bridgeTimeoutFor(args: readonly string[] | undefined): number | null {
  if (args && args.length > 1 && LONG_LIVED_SUBCOMMANDS.has(String(args[1]))) return null;
  const script = args && args.length > 0 ? path.basename(String(args[0])) : "";
  const sub = args && args.length > 1 ? BRIDGE_SUBCOMMAND_TIMEOUTS_MS[`${script} ${String(args[1])}`] : undefined;
  return sub ?? BRIDGE_TIMEOUTS_MS[script] ?? null;
}

export const LINK_SHARE_SCRIPT = "mavlink_link_share.py";

/** Point every --connection value that has a ready link share at the share's port. */
export function redirectConnectionArgs(args: readonly string[]): string[] {
  const out = [...args];
  for (let i = 0; i < out.length; i++) {
    const a = String(out[i]);
    if (a === "--connection" && i + 1 < out.length) {
      out[i + 1] = redirectToShare(String(out[i + 1]));
      i++;
    } else if (a.startsWith("--connection=")) {
      out[i] = `--connection=${redirectToShare(a.slice("--connection=".length))}`;
    }
  }
  return out;
}

/** The script that manages signing keys on the vehicle; its routes pass it the keys themselves. */
export const SIGNING_SCRIPT = "mavlink_signing.py";

/** The first --connection value in argv, or null. */
export function connectionArgOf(args: readonly string[]): string | null {
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i]);
    if (a === "--connection" && i + 1 < args.length) return String(args[i + 1]);
    if (a.startsWith("--connection=")) return a.slice("--connection=".length);
  }
  return null;
}

/** True when args[0] is one of our Python bridges (scripts/**.py): the only programs given a signing key. */
function isOwnBridge(args: readonly string[]): boolean {
  const script = String(args[0] ?? "");
  if (!script.endsWith(".py")) return false;
  const abs = path.resolve(process.cwd(), script);
  return abs.startsWith(path.resolve(process.cwd(), "scripts") + path.sep) && path.basename(abs) !== SIGNING_SCRIPT;
}

export class SigningKeyUnavailable extends Error {}

/**
 * RI-S9b: the environment a bridge needs to sign on its link. A link with a
 * per-vehicle key gets that key in MOUSE_MAVLINK_SIGNING_KEY (64 hex), which
 * replaces any global key for this one process. The key travels in the
 * child's environment, never in argv: argv is readable by every local user
 * through ps, a process's environment only by the same user and root. Links
 * without a per-vehicle key keep the inherited environment, so
 * MOUSE_MAVLINK_SIGNING_KEY still works as the global key. Returns the options
 * unchanged when there is nothing to add; throws SigningKeyUnavailable when the
 * link has a key that cannot be read (the bridge must not then run unsigned or
 * with another key).
 */
export function withSigningEnv<T extends SpawnOptions | undefined>(args: readonly string[], options: T): T | SpawnOptions {
  if (!isOwnBridge(args)) return options;
  const conn = connectionArgOf(args);
  if (!conn) return options;
  let key: Buffer | null;
  try {
    key = mavlinkSigningStore().activeKeyFor(conn);
  } catch (err: any) {
    throw new SigningKeyUnavailable(`The MAVLink signing key for this link cannot be read: ${err?.message || err}`);
  }
  if (!key) return options;
  const env = { ...(options?.env ?? process.env), [GLOBAL_KEY_ENV]: key.toString("hex") };
  key.fill(0);
  return { ...(options ?? {}), env };
}

type Spawner = typeof nodeSpawn;
let spawner: Spawner = nodeSpawn;
/** Test seam. */
export function __setSpawnerForTests(s: Spawner | null): void {
  spawner = s ?? nodeSpawn;
}

/**
 * Drop-in replacement for child_process.spawn used by the route handlers.
 *
 * - Always attaches an `error` listener. Without one, a missing interpreter
 *   (ENOENT) or EPERM is an unhandled 'error' event that crashes the whole
 *   server. Node still emits 'close' afterwards, so callers' existing
 *   close-based result handling keeps working.
 * - Handles EPIPE on stdin when a bridge exits before reading its input.
 * - Applies BRIDGE_TIMEOUTS_MS to known one-shot bridges (SIGKILL; the caller
 *   then sees a close with no valid JSON and reports a failure).
 */
export function safeSpawn(command: string, args?: readonly string[], options?: SpawnOptionsWithoutStdio): ChildProcessWithoutNullStreams;
export function safeSpawn(command: string, args: readonly string[], options: SpawnOptions): ChildProcess;
export function safeSpawn(command: string, args: readonly string[] = [], options?: SpawnOptions): ChildProcess {
  // RI-S9: every --connection value is validated (and udp:<remote> normalized to
  // udpout:) before pymavlink sees it. A rejected value never starts a process.
  try {
    args = validateConnectionArgs(args);
  } catch (err) {
    if (err instanceof ConnectionStringError) return rejectedChild(err.message);
    throw err;
  }
  // RI-S9b: the per-vehicle signing key, looked up by the link's own name
  // (before any link-share redirection: a share relays signed frames as they are).
  try {
    options = withSigningEnv(args, options);
  } catch (err) {
    if (err instanceof SigningKeyUnavailable) return rejectedChild(err.message, false);
    throw err;
  }
  // REMOTE-LINK-POLICY: a remote drone that fails the remote-link policy gets
  // setup and recovery bridges only (server/remoteLink/policy.ts).
  const policyGate = remoteLinkSpawnGate(args);
  if (policyGate?.refuse) return rejectedChild(policyGate.refuse, false);
  // RI-S5b: a link owned by a link share is opened through the share's port.
  // The share process itself must open the real link.
  if (path.basename(String(args[0] ?? "")) !== LINK_SHARE_SCRIPT) args = redirectConnectionArgs(args);
  const child = options ? spawner(command, args, options) : spawner(command, args);
  policyGate?.onSpawn?.(child);
  const label = `${path.basename(command)} ${args[0] ? path.basename(String(args[0])) : ""}`.trim();
  child.on("error", (err: NodeJS.ErrnoException) => {
    console.warn(`[bridge] ${label} failed to start/run: ${err?.code || ""} ${err?.message || err}`);
  });
  child.stdin?.on("error", (err: NodeJS.ErrnoException) => {
    if (err?.code !== "EPIPE") console.warn(`[bridge] ${label} stdin error: ${err?.message || err}`);
  });
  const timeoutMs = bridgeTimeoutFor(args);
  if (timeoutMs) {
    const timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        console.warn(`[bridge] ${label} exceeded ${timeoutMs} ms; killing`);
        child.kill("SIGKILL");
      }
    }, timeoutMs);
    timer.unref();
    child.once("close", () => clearTimeout(timer));
  }
  return child;
}

/**
 * A stand-in child process for a request refused before spawning. It behaves like
 * a bridge that printed a JSON error and exited with status 2, so every caller's
 * existing stdout/close handling reports the error to the client.
 */
function rejectedChild(message: string, isConnectionError = true): ChildProcess {
  const text = isConnectionError ? `Invalid connection: ${message}` : message;
  const child: any = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new Writable({ write: (_c, _e, cb) => cb() });
  child.exitCode = null;
  child.signalCode = null;
  child.pid = undefined;
  child.kill = () => false;
  setImmediate(() => {
    child.stdout.end(JSON.stringify({ success: false, error: text }) + "\n");
    child.stderr.end(`${text}\n`);
    // Let the buffered stdout/stderr 'data' events (nextTick) fire before close.
    setImmediate(() => {
      child.exitCode = 2;
      child.emit("exit", 2, null);
      child.emit("close", 2, null);
    });
  });
  return child as ChildProcess;
}
