import net from "net";
import { EventEmitter } from "events";
import { WebSocket } from "ws";
import { MavlinkFramer, frameComponentId, frameMessageId, frameSystemId, heartbeatTypeAutopilot } from "./mavlinkFramer";

/** MAV_TYPE_GCS, MAV_AUTOPILOT_INVALID: heartbeats that are not from a flight controller. */
const MAV_TYPE_GCS = 6;
const MAV_AUTOPILOT_INVALID = 8;
import type { PublicDevice } from "./deviceStore";

/**
 * The server end of the remote link (REMOTE-LINK-1).
 *
 * For every enrolled device the server listens on 127.0.0.1:<localPort> (TCP).
 * The existing bridges connect there with `tcp:127.0.0.1:<localPort>`, exactly
 * as they would to SITL or a radio bridge, and several may be connected at once
 * (telemetry stream, commands, parameter reads...): this is a small MAVLink
 * router. Frames from the drone go to every local client; frames from any
 * local client go to the drone. Whole frames only, so clients never interleave.
 *
 * Nothing is queued across an outage: while the drone is not connected, frames
 * from the bridges are dropped (a command must never reach the vehicle minutes
 * late), and the ground station's heartbeats stop reaching the vehicle, which is
 * exactly what the vehicle's lost-link failsafe watches for.
 */

export interface HubOptions {
  /** Most bytes waiting in a local client's socket before its frames are dropped. */
  clientBufferLimit?: number;
  /** Most bytes waiting in the drone's WebSocket before uplink frames are dropped. */
  wsBufferLimit?: number;
  /** Most bytes per second accepted from the drone; the rest is dropped. */
  maxBytesPerSecond?: number;
  /** Local clients per device. */
  maxClients?: number;
  /** WebSocket ping interval; a peer that misses one pong is dropped. */
  pingIntervalMs?: number;
  host?: string;
}

interface Counters {
  framesUp: number;
  framesDown: number;
  bytesUp: number;
  bytesDown: number;
  droppedUpNoLink: number;
  droppedUpBackpressure: number;
  droppedDownBackpressure: number;
  droppedDownRate: number;
}

function zeroCounters(): Counters {
  return { framesUp: 0, framesDown: 0, bytesUp: 0, bytesDown: 0, droppedUpNoLink: 0, droppedUpBackpressure: 0, droppedDownBackpressure: 0, droppedDownRate: 0 };
}

interface Session {
  ws: WebSocket;
  address: string;
  connectedAt: number;
  lastRxAt: number;
  alive: boolean;
  framer: MavlinkFramer;
  windowStart: number;
  windowBytes: number;
  pingTimer: NodeJS.Timeout;
}

interface DeviceLink {
  device: PublicDevice;
  server: net.Server | null;
  listening: boolean;
  listenError: string | null;
  clients: Set<net.Socket>;
  session: Session | null;
  counters: Counters;
  vehicleSysId: number | null;
  lastHeartbeatAt: number | null;
  /** From the flight controller's heartbeat, cleared when a session starts (never assumed). */
  vehicleMavAutopilot: number | null;
  vehicleMavType: number | null;
  lastDisconnectAt: number | null;
  lastDisconnectReason: string | null;
}

export interface DeviceLinkStatus {
  deviceId: string;
  droneId: string;
  localPort: number;
  connectionString: string;
  listening: boolean;
  listenError: string | null;
  connected: boolean;
  connectedAt: string | null;
  remoteAddress: string | null;
  lastRxAt: string | null;
  lastVehicleHeartbeatAt: string | null;
  vehicleSysId: number | null;
  localClients: number;
  lastDisconnectAt: string | null;
  lastDisconnectReason: string | null;
  counters: Counters;
}

/** WebSocket close codes the companion understands (4000-4999 are application codes). */
export const CLOSE_REPLACED = 4000;
export const CLOSE_REVOKED = 4403;
export const CLOSE_SERVER_STOPPING = 1001;

export function localConnectionString(port: number): string {
  return `tcp:127.0.0.1:${port}`;
}

const iso = (t: number | null) => (t ? new Date(t).toISOString() : null);

export class RelayHub extends EventEmitter {
  private links = new Map<string, DeviceLink>();
  private readonly clientBufferLimit: number;
  private readonly wsBufferLimit: number;
  private readonly maxBytesPerSecond: number;
  private readonly maxClients: number;
  private readonly pingIntervalMs: number;
  private readonly host: string;

  constructor(opts: HubOptions = {}) {
    super();
    this.clientBufferLimit = opts.clientBufferLimit ?? 256 * 1024;
    this.wsBufferLimit = opts.wsBufferLimit ?? 256 * 1024;
    this.maxBytesPerSecond = opts.maxBytesPerSecond ?? 1024 * 1024;
    this.maxClients = opts.maxClients ?? 16;
    this.pingIntervalMs = opts.pingIntervalMs ?? 10_000;
    this.host = opts.host ?? "127.0.0.1";
  }

  /** Start (or keep) the local listener for an active device. */
  ensureDevice(device: PublicDevice): Promise<void> {
    let link = this.links.get(device.id);
    if (!link) {
      link = {
        device,
        server: null,
        listening: false,
        listenError: null,
        clients: new Set(),
        session: null,
        counters: zeroCounters(),
        vehicleSysId: null,
        lastHeartbeatAt: null,
        vehicleMavAutopilot: null,
        vehicleMavType: null,
        lastDisconnectAt: null,
        lastDisconnectReason: null,
      };
      this.links.set(device.id, link);
    } else {
      link.device = device;
    }
    if (link.server) return Promise.resolve();
    return this.listen(link);
  }

  private listen(link: DeviceLink): Promise<void> {
    const server = net.createServer((sock) => this.onLocalClient(link, sock));
    server.maxConnections = this.maxClients;
    link.server = server;
    return new Promise((resolve) => {
      server.once("error", (err: any) => {
        link.listening = false;
        link.listenError = err?.code === "EADDRINUSE" ? `port ${link.device.localPort} is already in use` : String(err?.message || err);
        console.warn(`[remote-link] device ${link.device.id}: cannot listen on ${this.host}:${link.device.localPort}: ${link.listenError}`);
        link.server = null;
        this.emitStatus(link);
        resolve();
      });
      server.listen(link.device.localPort, this.host, () => {
        link.listening = true;
        link.listenError = null;
        this.emitStatus(link);
        resolve();
      });
    });
  }

  private onLocalClient(link: DeviceLink, sock: net.Socket): void {
    sock.setNoDelay(true);
    link.clients.add(sock);
    const framer = new MavlinkFramer();
    sock.on("data", (chunk: Buffer) => {
      const frames = framer.push(chunk);
      if (frames.length) this.sendUp(link, frames);
    });
    const drop = () => {
      link.clients.delete(sock);
      this.emitStatus(link);
    };
    sock.on("close", drop);
    sock.on("error", () => sock.destroy());
    this.emitStatus(link);
  }

  /** Bridge -> drone. Dropped, never queued, while the drone is away or slow. */
  private sendUp(link: DeviceLink, frames: Buffer[]): void {
    const s = link.session;
    if (!s || s.ws.readyState !== WebSocket.OPEN) {
      link.counters.droppedUpNoLink += frames.length;
      return;
    }
    if (s.ws.bufferedAmount > this.wsBufferLimit) {
      link.counters.droppedUpBackpressure += frames.length;
      return;
    }
    const payload = frames.length === 1 ? frames[0] : Buffer.concat(frames);
    s.ws.send(payload, { binary: true });
    link.counters.framesUp += frames.length;
    link.counters.bytesUp += payload.length;
  }

  /** Drone -> every bridge; a client whose socket is backed up loses whole frames. */
  private sendDown(link: DeviceLink, frames: Buffer[]): void {
    for (const f of frames) {
      if (frameMessageId(f) === 0) {
        // HEARTBEAT: remember which system is on the far end, for the status view.
        const sys = frameSystemId(f);
        if (sys !== null && sys !== 255) {
          link.vehicleSysId = sys;
          link.lastHeartbeatAt = Date.now();
        }
        // Which autopilot is on the far end (remote-link policy: which GCS-failsafe
        // parameter to read). Only flight-controller heartbeats count; the
        // autopilot component (1) wins over companions and peripherals.
        const hb = heartbeatTypeAutopilot(f);
        if (hb && hb.type !== MAV_TYPE_GCS && hb.autopilot !== MAV_AUTOPILOT_INVALID) {
          if (link.vehicleMavAutopilot === null || frameComponentId(f) === 1) {
            link.vehicleMavAutopilot = hb.autopilot;
            link.vehicleMavType = hb.type;
          }
        }
      }
    }
    const payload = frames.length === 1 ? frames[0] : Buffer.concat(frames);
    link.counters.framesDown += frames.length;
    link.counters.bytesDown += payload.length;
    for (const c of Array.from(link.clients)) {
      if (c.destroyed) continue;
      if (c.writableLength > this.clientBufferLimit) {
        link.counters.droppedDownBackpressure += frames.length;
        continue;
      }
      c.write(payload);
    }
  }

  /** Attach an authenticated drone WebSocket. A newer connection replaces an older one. */
  attach(device: PublicDevice, ws: WebSocket, address: string): void {
    const link = this.links.get(device.id);
    if (!link) {
      ws.close(CLOSE_REVOKED, "device not active");
      return;
    }
    if (link.session) this.endSession(link, CLOSE_REPLACED, "replaced by a newer connection");

    const session: Session = {
      ws,
      address,
      connectedAt: Date.now(),
      lastRxAt: Date.now(),
      alive: true,
      framer: new MavlinkFramer(),
      windowStart: Date.now(),
      windowBytes: 0,
      pingTimer: setInterval(() => {
        if (!session.alive) {
          this.endSession(link, 1011, "no pong", session);
          return;
        }
        session.alive = false;
        try {
          ws.ping();
        } catch {
          /* closed */
        }
      }, this.pingIntervalMs),
    };
    session.pingTimer.unref?.();
    link.session = session;
    // The vehicle behind a new session may not be the one seen before.
    link.vehicleMavAutopilot = null;
    link.vehicleMavType = null;

    ws.on("pong", () => {
      session.alive = true;
    });
    ws.on("message", (data: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => {
      if (link.session !== session) return;
      session.alive = true;
      session.lastRxAt = Date.now();
      if (!isBinary) return; // only binary MAVLink is relayed
      const buf = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
      const now = Date.now();
      if (now - session.windowStart >= 1000) {
        session.windowStart = now;
        session.windowBytes = 0;
      }
      session.windowBytes += buf.length;
      if (session.windowBytes > this.maxBytesPerSecond) {
        link.counters.droppedDownRate += 1;
        session.framer.reset();
        return;
      }
      const frames = session.framer.push(buf);
      if (frames.length) this.sendDown(link, frames);
    });
    ws.on("close", (code: number, reason: Buffer) => {
      if (link.session === session) this.endSession(link, code, reason?.toString() || "closed", session);
    });
    ws.on("error", () => {
      if (link.session === session) this.endSession(link, 1011, "socket error", session);
    });
    this.emitStatus(link);
    // Remote-link policy: re-check the vehicle on every (re)attach.
    this.emit("attached", { deviceId: device.id, droneId: device.droneId, localPort: link.device.localPort });
  }

  /** True while the device's drone is connected. */
  isConnected(deviceId: string): boolean {
    return Boolean(this.links.get(deviceId)?.session);
  }

  /** MAV_AUTOPILOT / MAV_TYPE from the current session's flight-controller heartbeat, or null. */
  vehicleIdentity(deviceId: string): { mavAutopilot: number; mavType: number | null } | null {
    const link = this.links.get(deviceId);
    if (!link?.session || link.vehicleMavAutopilot === null) return null;
    return { mavAutopilot: link.vehicleMavAutopilot, mavType: link.vehicleMavType };
  }

  /**
   * A JSON control message to the companion (a WebSocket text message; MAVLink
   * is only ever binary, and older companions ignore text). False if not connected.
   */
  sendNotice(deviceId: string, notice: Record<string, unknown>): boolean {
    const s = this.links.get(deviceId)?.session;
    if (!s || s.ws.readyState !== WebSocket.OPEN) return false;
    try {
      s.ws.send(JSON.stringify(notice));
      return true;
    } catch {
      return false;
    }
  }

  /** Device ids with a connected drone. */
  connectedDeviceIds(): string[] {
    return Array.from(this.links.values()).filter((l) => l.session).map((l) => l.device.id);
  }

  private endSession(link: DeviceLink, code: number, reason: string, only?: Session): void {
    const s = link.session;
    if (!s || (only && s !== only)) return;
    clearInterval(s.pingTimer);
    link.session = null;
    link.lastDisconnectAt = Date.now();
    link.lastDisconnectReason = reason;
    try {
      if (s.ws.readyState === WebSocket.OPEN || s.ws.readyState === WebSocket.CONNECTING) {
        s.ws.close(code, reason.slice(0, 120));
        // Do not wait for the peer's close frame.
        setTimeout(() => s.ws.terminate(), 1000).unref?.();
      }
    } catch {
      s.ws.terminate();
    }
    this.emitStatus(link);
  }

  /** Revoked: drop the drone at once and close the local port and every bridge on it. */
  async removeDevice(deviceId: string, reason = "device revoked"): Promise<void> {
    const link = this.links.get(deviceId);
    if (!link) return;
    this.links.delete(deviceId);
    const s = link.session;
    this.endSession(link, CLOSE_REVOKED, reason);
    // Nothing more is relayed from here on. The close frame (4403) gets a moment to
    // reach the companion, which then stops retrying; then the socket is cut.
    if (s) setTimeout(() => s.ws.terminate(), 250).unref?.();
    for (const c of Array.from(link.clients)) c.destroy();
    link.clients.clear();
    const server = link.server;
    link.server = null;
    link.listening = false;
    if (server) await new Promise<void>((r) => server.close(() => r()));
    this.emit("status", { deviceId, droneId: link.device.droneId, removed: true });
  }

  status(deviceId: string): DeviceLinkStatus | null {
    const link = this.links.get(deviceId);
    return link ? this.toStatus(link) : null;
  }

  allStatus(): DeviceLinkStatus[] {
    return Array.from(this.links.values()).map((l) => this.toStatus(l));
  }

  private toStatus(link: DeviceLink): DeviceLinkStatus {
    const s = link.session;
    return {
      deviceId: link.device.id,
      droneId: link.device.droneId,
      localPort: link.device.localPort,
      connectionString: localConnectionString(link.device.localPort),
      listening: link.listening,
      listenError: link.listenError,
      connected: Boolean(s),
      connectedAt: iso(s?.connectedAt ?? null),
      remoteAddress: s?.address ?? null,
      lastRxAt: iso(s?.lastRxAt ?? null),
      lastVehicleHeartbeatAt: iso(link.lastHeartbeatAt),
      vehicleSysId: link.vehicleSysId,
      localClients: link.clients.size,
      lastDisconnectAt: iso(link.lastDisconnectAt),
      lastDisconnectReason: link.lastDisconnectReason,
      counters: { ...link.counters },
    };
  }

  private emitStatus(link: DeviceLink): void {
    const s = this.toStatus(link);
    // Counters change on every frame; listeners only need the connection state.
    this.emit("status", { deviceId: s.deviceId, droneId: s.droneId, connected: s.connected, listening: s.listening, localClients: s.localClients });
  }

  async stop(): Promise<void> {
    for (const link of Array.from(this.links.values())) {
      this.endSession(link, CLOSE_SERVER_STOPPING, "server stopping");
      for (const c of Array.from(link.clients)) c.destroy();
      await new Promise<void>((r) => (link.server ? link.server.close(() => r()) : r()));
    }
    this.links.clear();
  }
}
