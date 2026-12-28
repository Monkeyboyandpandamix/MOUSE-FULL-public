/**
 * RI-S5b: vehicle commands take priority over one-shot manual control on
 * exclusive links.
 *
 * Manual control over a serial port or a TCP/UDP listener runs one bridge
 * process per request (only udpout: links, relay ports and links with a link
 * share get a persistent session, see
 * manualControlSession.ts). Those links take one client at a time, so an abort,
 * mode change or geofence action had to wait for any manual process holding
 * the link: in ArduCopter SITL an abort sent during a 2 s manual request took
 * 3 s instead of ~1 s, and a gamepad keeps queueing more requests. On Linux a
 * serial port can even be opened twice, splitting the byte stream between
 * the processes.
 *
 * Every other vehicle command now stops the one-shot manual processes on its
 * link first. Stopping one only stops stick input; the flight controller then
 * behaves exactly as when the operator lets go of the sticks.
 */
import { connectionIdentity } from "../mavlinkConnection";

type Killable = { kill(signal?: NodeJS.Signals | number): boolean; once(event: "close" | "exit", fn: () => void): unknown };

const running = new Map<string, Set<Killable>>();

// One key per physical link, whatever spelling the request used (a command on
// "/dev/ttyACM0,115200" must stop manual input running on "/dev/ttyACM0").
function linkKey(connectionString: string): string {
  return connectionIdentity(connectionString);
}

export function trackManualOneShot(connectionString: string, child: Killable): void {
  const key = linkKey(connectionString);
  if (!key) return;
  let set = running.get(key);
  if (!set) running.set(key, (set = new Set()));
  set.add(child);
  const done = () => {
    const s = running.get(key);
    if (!s) return;
    s.delete(child);
    if (s.size === 0) running.delete(key);
  };
  child.once("close", done);
  child.once("exit", done);
}

/** Stop one-shot manual control on this link. Returns how many were stopped. */
export function preemptManualControl(connectionString: string): number {
  const key = linkKey(connectionString);
  const set = running.get(key);
  // A command also discards stick input still waiting for the link.
  pendingLaunch.delete(key);
  if (!set || set.size === 0) return 0;
  let n = 0;
  for (const child of Array.from(set)) {
    try {
      if (child.kill("SIGTERM")) n++;
    } catch {
      // already gone
    }
  }
  running.delete(key);
  return n;
}

/** The value after --connection in a bridge argv, if any. */
export function connectionFromArgs(args: readonly string[]): string | null {
  const i = args.indexOf("--connection");
  return i >= 0 && i + 1 < args.length ? String(args[i + 1]) : null;
}

/**
 * Latest-wins queue for one-shot manual control on exclusive links.
 *
 * Each one-shot takes about a second (start, connect, send), one at a time per
 * link, while the gamepad sends a request every 140 ms. Queued in full, 2.8 s
 * of stick input kept reaching the SITL vehicle until 11.6 s: about 9 s of
 * stale input after the operator let go. Now at most one runs per link; while
 * it runs only the newest request is kept, and it is dropped if it is older
 * than ONE_SHOT_MAX_AGE_MS by the time the link is free.
 */
export const ONE_SHOT_MAX_AGE_MS = 1000;

type Launch = () => Promise<unknown>;
const inFlight = new Set<string>();
const pendingLaunch = new Map<string, { launch: Launch; at: number }>();

export type OneShotOutcome<T> = { queued: false; result: T } | { queued: true; replaced: boolean };

export async function submitManualOneShot<T>(
  connectionString: string,
  launch: () => Promise<T>,
  clock: () => number = Date.now,
): Promise<OneShotOutcome<T>> {
  const key = linkKey(connectionString);
  if (inFlight.has(key)) {
    const replaced = pendingLaunch.has(key);
    pendingLaunch.set(key, { launch, at: clock() });
    return { queued: true, replaced };
  }
  inFlight.add(key);
  try {
    return { queued: false, result: await launch() };
  } finally {
    inFlight.delete(key);
    const next = pendingLaunch.get(key);
    pendingLaunch.delete(key);
    if (next && clock() - next.at <= ONE_SHOT_MAX_AGE_MS) {
      void submitManualOneShot(connectionString, next.launch as () => Promise<unknown>, clock).catch(() => {});
    }
  }
}

export function __resetManualPreemptionForTests(): void {
  running.clear();
  inFlight.clear();
  pendingLaunch.clear();
}
