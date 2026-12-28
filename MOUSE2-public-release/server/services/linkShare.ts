import path from "path";
import type { ChildProcess } from "child_process";
import { LINK_SHARE_SCRIPT, safeSpawn } from "../bridge";
import { connectionIdentity, validateConnectionString, ConnectionStringError } from "../mavlinkConnection";
import { allShares, registerShare, shareFor, unregisterShare, type ShareEntry } from "../linkShareRegistry";
import { isSharedVehicleLink } from "../sharedLinks";

/**
 * RI-S5b: share one exclusive vehicle link between the ground station's programs.
 *
 * A serial port, single-client TCP link or UDP listener can be opened by one
 * process at a time, so manual control on those links had to open, send and
 * close for every input (bursty sticks), and the telemetry stream needed a
 * second router output. A link share is one long-lived
 * scripts/mavlink_link_share.py that owns the link and serves whole MAVLink
 * frames to local clients on tcp:127.0.0.1:<port>. While it is ready, every
 * bridge started with that link is pointed at the port (server/bridge.ts), so
 * commands, the telemetry stream and a persistent manual session run together.
 *
 * The process is restarted with backoff if it exits (e.g. the USB cable was
 * pulled). While it is down the share is "not ready" and bridges open the link
 * directly, as before.
 */

export interface LinkShareStatus {
  connectionString: string;
  port: number;
  running: boolean;
  ready: boolean;
  startedAt: number;
  restarts: number;
  clients: number;
  framesUp: number;
  framesDown: number;
  droppedToClients: number;
  vehicleRxAgoS: number | null;
  lastError: string | null;
}

interface Share extends ShareEntry {
  child: ChildProcess | null;
  wanted: boolean;
  restartTimer: NodeJS.Timeout | null;
  status: LinkShareStatus;
}

export class LinkShareError extends Error {}

const shares = new Map<string, Share>();
// One interpreter for every bridge (server/pythonEnv.ts); "python3" on PATH may lack pymavlink.
import { PYTHON_EXEC } from "../pythonEnv";
const RESTART_MIN_MS = 2_000;
const RESTART_MAX_MS = 30_000;
export const MAX_LINK_SHARES = 16;

type Spawn = typeof safeSpawn;
let spawnImpl: Spawn = safeSpawn;
export function __setLinkShareSpawnForTests(s: Spawn | null): void {
  spawnImpl = s ?? safeSpawn;
}

export function linkSharePortBase(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.MOUSE_LINK_SHARE_PORT_BASE);
  return Number.isInteger(n) && n >= 1024 && n <= 65535 - MAX_LINK_SHARES ? n : 47300;
}

function allocatePort(): number {
  const used = new Set(allShares().map((e) => e.port));
  const base = linkSharePortBase();
  for (let p = base; p < base + MAX_LINK_SHARES; p++) if (!used.has(p)) return p;
  throw new LinkShareError(`At most ${MAX_LINK_SHARES} link shares can run at once`);
}

function spawnShare(s: Share): void {
  const script = path.resolve(process.cwd(), "scripts", LINK_SHARE_SCRIPT);
  const child = spawnImpl(PYTHON_EXEC, [script, "--connection", s.connectionString, "--listen-port", String(s.port)], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  s.child = child;
  s.status.running = true;
  let buf = "";
  // Drain stderr: a full, unread pipe (~64 KB of warnings) blocks the child
  // without it exiting, so it would never be restarted. Keep the last lines for logs.
  let stderrTail = "";
  child.stderr?.on("data", (d: Buffer) => {
    stderrTail = (stderrTail + d.toString()).slice(-4000);
  });
  child.on("close", (code: number | null) => {
    if (code && stderrTail.trim()) console.warn(`[${path.basename(script)}] exited ${code}: ${stderrTail.trim().split("\n").slice(-3).join(" | ")}`);
  });
  child.stdout?.on("data", (d: Buffer) => {
    buf += d.toString();
    if (buf.length > 200_000) buf = buf.slice(-20_000);
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg?.type === "ready") {
        s.ready = true;
        s.status.ready = true;
        s.status.lastError = null;
      } else if (msg?.type === "status") {
        for (const k of ["clients", "framesUp", "framesDown", "droppedToClients"] as const) {
          if (Number.isFinite(msg[k])) s.status[k] = Number(msg[k]);
        }
        s.status.vehicleRxAgoS = Number.isFinite(msg.vehicleRxAgoS) ? Number(msg.vehicleRxAgoS) : null;
      } else if (msg?.type === "error") {
        s.status.lastError = String(msg.error || "link share error").slice(0, 300);
      }
    }
  });
  child.on("close", () => {
    s.child = null;
    s.ready = false;
    s.status.ready = false;
    s.status.running = false;
    s.status.clients = 0;
    if (!s.wanted) return;
    s.status.restarts += 1;
    const delay = Math.min(RESTART_MAX_MS, RESTART_MIN_MS * 2 ** Math.min(4, s.status.restarts - 1));
    s.restartTimer = setTimeout(() => {
      s.restartTimer = null;
      if (s.wanted) spawnShare(s);
    }, delay);
    s.restartTimer.unref?.();
  });
}

/** Start sharing an exclusive link. Starting one that is already shared returns its status. */
export function startLinkShare(connectionString: string): LinkShareStatus {
  let v: string;
  try {
    v = validateConnectionString(String(connectionString ?? "").trim());
  } catch (err) {
    throw new LinkShareError(err instanceof ConnectionStringError ? err.message : "Invalid connection string");
  }
  if (v.startsWith("udpout:") || v.startsWith("udpbcast:")) {
    throw new LinkShareError("This link can already be shared (udpout:); a link share is for serial ports, TCP links and UDP listeners");
  }
  if (isSharedVehicleLink(v)) throw new LinkShareError("This is already a shared local port");
  const existing = shareFor(v);
  if (existing) return (shares.get(existing.identity) as Share).status;
  const identity = connectionIdentity(v);
  const port = allocatePort();
  const s: Share = {
    identity,
    connectionString: v,
    port,
    ready: false,
    child: null,
    wanted: true,
    restartTimer: null,
    status: {
      connectionString: v,
      port,
      running: false,
      ready: false,
      startedAt: Date.now(),
      restarts: 0,
      clients: 0,
      framesUp: 0,
      framesDown: 0,
      droppedToClients: 0,
      vehicleRxAgoS: null,
      lastError: null,
    },
  };
  shares.set(identity, s);
  registerShare(s);
  spawnShare(s);
  return s.status;
}

export function stopLinkShare(connectionString: string): boolean {
  const e = shareFor(connectionString);
  if (!e) return false;
  const s = shares.get(e.identity);
  shares.delete(e.identity);
  unregisterShare(e.identity);
  if (!s) return true;
  s.wanted = false;
  s.ready = false;
  if (s.restartTimer) clearTimeout(s.restartTimer);
  s.restartTimer = null;
  try {
    s.child?.kill("SIGTERM");
  } catch {
    /* already gone */
  }
  return true;
}

export function linkShareStatus(): LinkShareStatus[] {
  return Array.from(shares.values()).map((s) => ({ ...s.status }));
}

export function stopAllLinkShares(): void {
  for (const s of Array.from(shares.values())) stopLinkShare(s.connectionString);
}

/** MOUSE_LINK_SHARE: comma-separated links to share when the server starts. */
export function startLinkSharesFromEnv(env: NodeJS.ProcessEnv = process.env): void {
  const list = String(env.MOUSE_LINK_SHARE || "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);
  for (const conn of list) {
    try {
      startLinkShare(conn);
      console.log(`[link-share] sharing ${conn}`);
    } catch (err) {
      console.warn(`[link-share] not sharing ${conn}: ${(err as Error).message}`);
    }
  }
}
