import { STATUS_CODES, type IncomingMessage, type Server } from "http";
import type { Duplex } from "stream";
import net from "net";
import { WebSocketServer } from "ws";
import { resolveDataDir } from "../dataDir";
import { RemoteLinkStore, type PublicDevice } from "./deviceStore";
import { RelayHub } from "./relayHub";
import {
  __resetRemoteLinkPolicyForTests,
  argValue,
  loopbackTcpPort,
  maxCredentialAgeMs,
  remoteLinkPolicy,
  rotationRequired,
  spawnGateFor,
  type SpawnGate,
} from "./policy";

export { RemoteLinkStore, RemoteLinkStoreError, formatEnrollmentCode } from "./deviceStore";
export { RelayHub, localConnectionString, CLOSE_REVOKED, CLOSE_REPLACED } from "./relayHub";

/** Where companions open the relay WebSocket (an HTTP upgrade, not an Express route). */
export const REMOTE_LINK_WS_PATH = "/api/remote-link/ws";
/** Largest WebSocket message accepted from a drone. MAVLink frames are at most 293 bytes. */
export const REMOTE_LINK_MAX_MESSAGE = 64 * 1024;

let store: RemoteLinkStore | null = null;
let hub: RelayHub | null = null;

function envInt(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    console.warn(`[remote-link] ignoring ${name}=${raw}: must be a whole number from ${min} to ${max}`);
    return fallback;
  }
  return n;
}

export function remoteLinkStore(): RemoteLinkStore {
  if (!store) {
    store = new RemoteLinkStore(resolveDataDir(), {
      portBase: envInt("MOUSE_REMOTE_LINK_PORT_BASE", 47100, 1024, 65000),
      portCount: envInt("MOUSE_REMOTE_LINK_PORT_COUNT", 100, 1, 500),
    });
  }
  return store;
}

export function remoteLinkHub(): RelayHub {
  if (!hub) hub = new RelayHub();
  return hub;
}

/**
 * True when `validated` (a validated connection string) is the local port of an
 * enrolled remote-link device. That port accepts any number of bridges at once
 * (the hub is a router), so unlike a serial port or a single-client TCP link it
 * can carry the telemetry stream and a manual-control session next to commands.
 */
export function isSharedRemoteLinkConnection(validated: string): boolean {
  const m = /^tcp:(127\.0\.0\.1|localhost):([0-9]{1,5})$/.exec(String(validated || "").trim());
  if (!m) return false;
  const port = Number(m[2]);
  try {
    return remoteLinkStore().activeDevices().some((d) => d.localPort === port);
  } catch {
    return false;
  }
}

/** The active remote-link device whose relay port `connection` (validated) names, or null. */
export function remoteDeviceFor(connection: string | null): PublicDevice | null {
  const port = loopbackTcpPort(connection);
  if (port === null) return null;
  try {
    return remoteLinkStore().activeDevices().find((d) => d.localPort === port) ?? null;
  } catch {
    // No readable registry: no relay ports were opened from it either.
    return null;
  }
}

/**
 * safeSpawn's remote-link policy hook (REMOTE-LINK-POLICY, policy.ts): refuses
 * flight bridges on the link of a restricted remote drone, and re-checks the
 * GCS failsafe after a parameter write. Null for every other link.
 */
export function remoteLinkSpawnGate(args: readonly string[]): SpawnGate | null {
  const device = remoteDeviceFor(argValue(args, "--connection"));
  return device ? spawnGateFor(device, args) : null;
}

/** Open the local port of every enrolled, unrevoked device. */
export async function startRemoteLinkListeners(): Promise<void> {
  const h = remoteLinkHub();
  for (const d of remoteLinkStore().activeDevices()) await h.ensureDevice(d);
}

export async function stopRemoteLink(): Promise<void> {
  if (hub) await hub.stop();
  hub = null;
}

/** Test seam: forget the singletons (the next call re-reads DATA_DIR). */
export async function __resetRemoteLinkForTests(): Promise<void> {
  await stopRemoteLink();
  store = null;
  failureWindows.clear();
  __resetRemoteLinkPolicyForTests();
}

// -- TLS / client address ---------------------------------------------------

type TrustFn = (addr: string, i: number) => boolean;

export function isLoopbackAddress(addr: string | undefined | null): boolean {
  const a = String(addr || "").replace(/^::ffff:/, "");
  return a === "::1" || (net.isIPv4(a) && a.startsWith("127."));
}

function firstHeader(v: string | string[] | undefined): string {
  return (Array.isArray(v) ? v[0] : v || "").split(",")[0].trim().toLowerCase();
}

/**
 * The client address and whether the connection reached us over TLS, with the
 * same proxy-trust rule Express uses (TRUST_PROXY, `trust proxy fn`).
 */
export function upgradeRequestInfo(req: IncomingMessage, trust: TrustFn | null): { address: string; secure: boolean } {
  const remote = req.socket.remoteAddress || "";
  const encrypted = Boolean((req.socket as any).encrypted);
  if (!trust || !trust(remote, 0)) return { address: remote, secure: encrypted };
  const xff = String(req.headers["x-forwarded-for"] || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .reverse();
  const chain = [remote, ...xff];
  let i = 0;
  while (i < chain.length - 1 && trust(chain[i], i)) i++;
  const proto = firstHeader(req.headers["x-forwarded-proto"]) || (encrypted ? "https" : "http");
  return { address: chain[i], secure: proto === "https" || proto === "wss" };
}

/** TLS is required unless the client is on this machine (a local proxy, or SITL tests). */
export function transportAllowed(info: { address: string; secure: boolean }): boolean {
  return info.secure || isLoopbackAddress(info.address);
}

// -- rate limits --------------------------------------------------------------

const failureWindows = new Map<string, number[]>();

function recentHits(key: string, windowMs: number): number[] {
  const now = Date.now();
  const hits = (failureWindows.get(key) || []).filter((t) => now - t < windowMs);
  failureWindows.set(key, hits);
  return hits;
}

/** True while `key` has `max` or more hits in the last window. */
export function isLimited(key: string, max: number, windowMs = 60_000): boolean {
  return recentHits(key, windowMs).length >= max;
}

export function recordHit(key: string, windowMs = 60_000): void {
  recentHits(key, windowMs).push(Date.now());
}

/** Count an attempt and say whether it is within `max` per window. */
export function allowAttempt(key: string, max: number, windowMs = 60_000): boolean {
  if (isLimited(key, max, windowMs)) return false;
  recordHit(key, windowMs);
  return true;
}

/** Failed WebSocket logins per address per minute before 429. */
export const WS_AUTH_FAILURES_PER_MIN = 10;

// -- WebSocket upgrade --------------------------------------------------------

let deviceWss: WebSocketServer | null = null;
let trustFn: TrustFn | null = null;

export function setRemoteLinkTrustFn(fn: TrustFn | null): void {
  trustFn = fn;
}

function rejectUpgrade(socket: Duplex, status: number, message: string): void {
  const body = JSON.stringify({ success: false, error: message });
  try {
    socket.write(
      `HTTP/1.1 ${status} ${STATUS_CODES[status] || "Error"}\r\n` +
        "Connection: close\r\nContent-Type: application/json\r\n" +
        `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
    );
  } finally {
    socket.destroy();
  }
}

export function bearerCredential(header: string | string[] | undefined): string | null {
  const v = Array.isArray(header) ? header[0] : header;
  const m = /^Bearer\s+(\S{1,200})$/i.exec(String(v || "").trim());
  return m ? m[1] : null;
}

/**
 * Authenticate a companion's upgrade request (credential in the Authorization
 * header, never in the URL) and hand the socket to the relay hub.
 */
export function handleRemoteLinkUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
  const info = upgradeRequestInfo(req, trustFn);
  if (!transportAllowed(info)) return rejectUpgrade(socket, 403, "TLS is required for the remote link");
  const failKey = `ws-fail:${info.address}`;
  if (isLimited(failKey, WS_AUTH_FAILURES_PER_MIN)) return rejectUpgrade(socket, 429, "Too many failed attempts; wait a minute");
  const credential = bearerCredential(req.headers.authorization);
  let device: PublicDevice | null = null;
  try {
    device = credential ? remoteLinkStore().authenticate(credential, info.address, { maxCredentialAgeMs: maxCredentialAgeMs() }) : null;
  } catch (error: any) {
    // This runs inside the HTTP 'upgrade' listener: a throw here (an unreadable
    // remote_link.json, say) would stop the whole server, not just this link.
    console.error(`[remote-link] device store unavailable: ${error?.message || error}`);
    return rejectUpgrade(socket, 503, "Remote link device store unavailable");
  }
  if (!device) {
    recordHit(failKey);
    return rejectUpgrade(socket, 401, "Invalid device credential");
  }
  if (!deviceWss) {
    deviceWss = new WebSocketServer({ noServer: true, maxPayload: REMOTE_LINK_MAX_MESSAGE, perMessageDeflate: false });
  }
  const h = remoteLinkHub();
  void h.ensureDevice(device).then(() => {
    deviceWss!.handleUpgrade(req, socket, head, (ws) => {
      h.attach(device, ws, info.address);
      noticeRotationIfDue(device.id, "connect");
    });
  });
}

/** Text message telling the companion to rotate its credential (remote_link.py `run` does, then reconnects). */
export const ROTATE_NOTICE_TYPE = "rotate_required";

/**
 * shortCodes policy: tell a connected device whose credential is over 30 days
 * old to rotate. The link keeps working meanwhile (7 days of grace).
 */
export function noticeRotationIfDue(deviceId: string, when: "connect" | "periodic"): boolean {
  const st = remoteLinkStore();
  const age = st.credentialAgeMs(deviceId);
  if (!rotationRequired(age, remoteLinkPolicy())) return false;
  const sent = remoteLinkHub().sendNotice(deviceId, {
    type: ROTATE_NOTICE_TYPE,
    reason: "the device credential is more than 30 days old",
    graceDays: 7,
  });
  if (sent) {
    const d = st.getDevice(deviceId);
    st.audit({ event: "device.rotation_requested", actor: "server", deviceId, droneId: d?.droneId, detail: `on ${when}; credential age ${Math.floor((age ?? 0) / 86_400_000)} days` });
  }
  return sent;
}

/**
 * One `upgrade` listener for the HTTP server: `/ws` (the browser's live
 * channel) and the remote link. Two `ws` servers attached with `server:` would
 * each refuse the other's path.
 */
export function routeUpgrades(
  httpServer: Server,
  handlers: Record<string, (req: IncomingMessage, socket: Duplex, head: Buffer) => void>,
): void {
  httpServer.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const url = String(req.url || "");
    const q = url.indexOf("?");
    const pathname = q === -1 ? url : url.slice(0, q);
    const handler = handlers[pathname];
    if (handler) {
      try {
        return handler(req, socket, head);
      } catch (error: any) {
        // An exception in an 'upgrade' listener would take the process down.
        console.error(`[ws] upgrade handler for ${pathname} failed: ${error?.message || error}`);
        return rejectUpgrade(socket, 500, "WebSocket upgrade failed");
      }
    }
    // Another listener (Vite's HMR socket in development) may own this path.
    if (httpServer.listenerCount("upgrade") > 1) return;
    rejectUpgrade(socket, 400, "Unknown WebSocket path");
  });
  httpServer.once("close", () => void stopRemoteLink());
}
