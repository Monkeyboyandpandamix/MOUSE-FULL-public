import { autopilotFromHeartbeat, getVehicleAdapter } from "../hal";
import type { PublicDevice } from "./deviceStore";
import { localConnectionString } from "./relayHub";
import {
  failsafeStatus,
  setFailsafeRecheckHandler,
  setFailsafeStatus,
  type FailsafeStatus,
  type RemoteLinkPolicy,
} from "./policy";

/**
 * Remote-link policy, requireGcsFailsafe (REMOTE-LINK-POLICY): reads the
 * vehicle's GCS-failsafe parameter through the relay and keeps the verdict
 * that safeSpawn's gate consults (policy.ts).
 *
 * - When a drone attaches (every time), the verdict goes to "checking" and the
 *   parameter is read. The autopilot is taken from the vehicle's own heartbeat
 *   on the relay, never assumed: ArduPilot FS_GCS_ENABLE (ArduPlane:
 *   FS_GCS_ENABL), PX4 NAV_DLL_ACT; 0 means disabled on both. Any other
 *   autopilot has no known parameter, so the failsafe cannot be confirmed.
 * - While the verdict is not "ok" it is read again every 30 s, and after any
 *   write of one of those parameters on the link.
 * - The parameter is only ever read here, never written.
 *
 * The reads go through the ordinary parameter bridge (safeSpawn lets it run on
 * a restricted link).
 */

export type ParamReader = (connection: string, name: string) => Promise<{ ok: true; value: number } | { ok: false; error: string }>;

export interface CheckerHub {
  on(event: "attached", fn: (e: { deviceId: string }) => void): unknown;
  off(event: "attached", fn: (e: { deviceId: string }) => void): unknown;
  isConnected(deviceId: string): boolean;
  vehicleIdentity(deviceId: string): { mavAutopilot: number; mavType: number | null } | null;
  connectedDeviceIds(): string[];
}

export interface CheckerOptions {
  hub: CheckerHub;
  /** Active (unrevoked) devices. */
  devices: () => PublicDevice[];
  policy: () => RemoteLinkPolicy;
  readParam?: ParamReader;
  /** Called when a device's verdict changes state. */
  onChange?: (deviceId: string, status: FailsafeStatus, previous: FailsafeStatus) => void;
  heartbeatWaitMs?: number;
  pollMs?: number;
  retryMs?: number;
  now?: () => number;
}

const defaultReader: ParamReader = async (connection, name) => {
  const r = await getVehicleAdapter({ connectionString: connection }).getParam(connection, name);
  if (r.ok && typeof r.data?.value === "number" && Number.isFinite(r.data.value)) return { ok: true, value: r.data.value };
  return { ok: false, error: (!r.ok && r.error) || "no value in the reply" };
};

/** GCS-failsafe parameters to try for an autopilot, in order. */
export function failsafeParamsFor(autopilot: string | null): string[] {
  if (autopilot === "ardupilot") return ["FS_GCS_ENABLE", "FS_GCS_ENABL"];
  if (autopilot === "px4") return ["NAV_DLL_ACT"];
  return [];
}

export class FailsafePolicyChecker {
  private readonly hub: CheckerHub;
  private readonly opts: CheckerOptions;
  private readonly readParam: ParamReader;
  private readonly generation = new Map<string, number>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly running = new Map<string, Promise<FailsafeStatus>>();
  private readonly onAttached = (e: { deviceId: string }) => void this.check(e.deviceId, "drone connected");
  private started = false;

  constructor(opts: CheckerOptions) {
    this.opts = opts;
    this.hub = opts.hub;
    this.readParam = opts.readParam ?? defaultReader;
  }

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.hub.on("attached", this.onAttached);
    setFailsafeRecheckHandler((deviceId, why) => void this.check(deviceId, why));
    this.checkConnected("server start");
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    this.hub.off("attached", this.onAttached);
    setFailsafeRecheckHandler(null);
    for (const t of Array.from(this.timers.values())) clearTimeout(t);
    this.timers.clear();
    this.generation.clear();
  }

  /** Re-check every connected drone (the protection was just turned on, or the server started). */
  checkConnected(why: string): void {
    for (const id of this.hub.connectedDeviceIds()) void this.check(id, why);
  }

  private set(deviceId: string, next: Omit<FailsafeStatus, "checkedAt"> & { checkedAt?: string | null }): FailsafeStatus {
    const prev = failsafeStatus(deviceId);
    const status: FailsafeStatus = { ...next, checkedAt: next.checkedAt ?? prev.checkedAt };
    setFailsafeStatus(deviceId, status);
    if (prev.state !== status.state || prev.reason !== status.reason) this.opts.onChange?.(deviceId, status, prev);
    return status;
  }

  private scheduleRetry(deviceId: string): void {
    const old = this.timers.get(deviceId);
    if (old) clearTimeout(old);
    if (!this.started) return;
    const t = setTimeout(() => {
      this.timers.delete(deviceId);
      void this.check(deviceId, "periodic re-check");
    }, this.opts.retryMs ?? 30_000);
    t.unref?.();
    this.timers.set(deviceId, t);
  }

  /**
   * Read the vehicle's GCS failsafe now. A newer check supersedes an older one
   * still in progress (its result is dropped).
   */
  check(deviceId: string, why: string): Promise<FailsafeStatus> {
    const gen = (this.generation.get(deviceId) ?? 0) + 1;
    this.generation.set(deviceId, gen);
    const old = this.timers.get(deviceId);
    if (old) clearTimeout(old);
    this.timers.delete(deviceId);
    const p = this.run(deviceId, gen, why).finally(() => {
      if (this.running.get(deviceId) === p) this.running.delete(deviceId);
    });
    this.running.set(deviceId, p);
    return p;
  }

  private current(deviceId: string, gen: number): boolean {
    return this.generation.get(deviceId) === gen;
  }

  private async run(deviceId: string, gen: number, why: string): Promise<FailsafeStatus> {
    if (!this.opts.policy().requireGcsFailsafe) return failsafeStatus(deviceId);
    const device = this.opts.devices().find((d) => d.id === deviceId);
    if (!device) return failsafeStatus(deviceId);
    const base = { autopilot: null as string | null, param: null as string | null, value: null as number | null };
    if (!this.hub.isConnected(deviceId)) {
      // Re-checked when it attaches.
      return this.set(deviceId, { state: "checking", reason: "Waiting for the drone to connect so its GCS failsafe can be read", ...base });
    }
    this.set(deviceId, { state: "checking", reason: `Reading the vehicle's GCS failsafe (${why})`, ...base });

    // The autopilot, from the flight controller's own heartbeat on the relay.
    const pollMs = this.opts.pollMs ?? 250;
    const end = this.now() + (this.opts.heartbeatWaitMs ?? 15_000);
    let ident = this.hub.vehicleIdentity(deviceId);
    while (!ident && this.now() < end && this.hub.isConnected(deviceId) && this.current(deviceId, gen)) {
      await new Promise((r) => setTimeout(r, pollMs));
      ident = this.hub.vehicleIdentity(deviceId);
    }
    if (!this.current(deviceId, gen)) return failsafeStatus(deviceId);
    if (!ident) {
      if (this.hub.isConnected(deviceId)) this.scheduleRetry(deviceId);
      return this.set(deviceId, {
        state: "checking",
        reason: "No flight-controller heartbeat on the relay yet, so the autopilot (and its GCS-failsafe parameter) is not known; retrying every 30 s",
        ...base,
      });
    }
    const autopilot = autopilotFromHeartbeat(ident.mavAutopilot);
    const names = failsafeParamsFor(autopilot);
    if (names.length === 0) {
      this.scheduleRetry(deviceId);
      return this.set(deviceId, {
        state: "blocked",
        reason: `The vehicle's autopilot (MAV_AUTOPILOT ${ident.mavAutopilot}) has no known GCS-failsafe parameter, so the failsafe cannot be confirmed; an admin can turn this protection off if another one stays on`,
        checkedAt: new Date(this.now()).toISOString(),
        ...base,
        autopilot,
      });
    }

    const conn = localConnectionString(device.localPort);
    let lastError = "";
    for (const name of names) {
      const r = await this.readParam(conn, name);
      if (!this.current(deviceId, gen)) return failsafeStatus(deviceId);
      const checkedAt = new Date(this.now()).toISOString();
      if (r.ok) {
        if (r.value === 0) {
          this.scheduleRetry(deviceId);
          return this.set(deviceId, {
            state: "blocked",
            reason: `${name} is 0: the vehicle's GCS failsafe is off. Turn it on (Geofencing > Lost-link return); it is read again after the write and every 30 s`,
            checkedAt,
            autopilot,
            param: name,
            value: 0,
          });
        }
        return this.set(deviceId, { state: "ok", reason: `${name} is ${r.value}: GCS failsafe on`, checkedAt, autopilot, param: name, value: r.value });
      }
      lastError = r.error;
      // ArduPlane names it FS_GCS_ENABL: try the next name only when this one does not exist.
      if (!/not found/i.test(r.error)) break;
    }
    this.scheduleRetry(deviceId);
    return this.set(deviceId, {
      state: "blocked",
      reason: `Could not read the GCS failsafe (${names.join(" / ")}): ${lastError || "no reply"}; retrying every 30 s`,
      checkedAt: new Date(this.now()).toISOString(),
      autopilot,
      param: null,
      value: null,
    });
  }
}

let checker: FailsafePolicyChecker | null = null;

export function startFailsafeChecker(opts: CheckerOptions): FailsafePolicyChecker {
  checker?.stop();
  checker = new FailsafePolicyChecker(opts);
  checker.start();
  return checker;
}

export function failsafeChecker(): FailsafePolicyChecker | null {
  return checker;
}

export function stopFailsafeChecker(): void {
  checker?.stop();
  checker = null;
}
