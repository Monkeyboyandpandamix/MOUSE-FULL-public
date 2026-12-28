// Raw mission read / verified write for the lost-link retrace
// (scripts/mavlink_retrace_mission.py). Spawned through safeSpawn, so the
// connection check, MAVLink signing and link sharing apply as for every bridge.
// Tests install a fake with setRetraceMissionBridge().
import path from "path";
import { safeSpawn } from "../bridge";
import { PYTHON_EXEC, SCRIPTS_DIR } from "../pythonEnv";
import type { HomePosition, RawMissionItem } from "./retrace";

export type BridgeResult<T> = { ok: true; data: T } | { ok: false; error: string };

export interface RawMissionRead {
  autopilot: string;
  items: RawMissionItem[];
  home: HomePosition | null;
}

export interface RetraceMissionBridge {
  read(connection: string): Promise<BridgeResult<RawMissionRead>>;
  /** Uploads `items` only if the vehicle's mission is still `expected`; succeeds only after a matching read-back. */
  write(connection: string, expected: RawMissionItem[], items: RawMissionItem[]): Promise<BridgeResult<{ items: RawMissionItem[] }>>;
}

const SCRIPT = "mavlink_retrace_mission.py";

function run(args: string[], stdin?: unknown): Promise<BridgeResult<any>> {
  return new Promise((resolve) => {
    let py;
    try {
      py = safeSpawn(PYTHON_EXEC, [path.join(SCRIPTS_DIR, SCRIPT), ...args]);
    } catch (e: any) {
      resolve({ ok: false, error: e?.message || "could not start the mission bridge" });
      return;
    }
    let out = "";
    let err = "";
    py.stdout.on("data", (d: Buffer) => (out += d.toString()));
    py.stderr.on("data", (d: Buffer) => (err += d.toString()));
    if (stdin !== undefined) {
      py.stdin.write(JSON.stringify(stdin));
      py.stdin.end();
    }
    py.on("close", () => {
      let parsed: any;
      try {
        parsed = JSON.parse(out.trim() || "{}");
      } catch {
        parsed = undefined;
      }
      if (parsed?.success === true) resolve({ ok: true, data: parsed });
      else resolve({ ok: false, error: String(parsed?.error || err.trim() || "mission bridge gave no answer") });
    });
  });
}

export const spawnRetraceMissionBridge: RetraceMissionBridge = {
  async read(connection) {
    const r = await run(["read", "--connection", connection]);
    if (!r.ok) return r;
    return { ok: true, data: { autopilot: String(r.data.autopilot), items: r.data.items ?? [], home: r.data.home ?? null } };
  },
  async write(connection, expected, items) {
    const r = await run(["write", "--connection", connection], { expected, items });
    if (!r.ok) return r;
    return { ok: true, data: { items: r.data.items ?? [] } };
  },
};

let current: RetraceMissionBridge = spawnRetraceMissionBridge;

export function getRetraceMissionBridge(): RetraceMissionBridge {
  return current;
}

/** Tests: install a fake (null: back to the spawning bridge). */
export function setRetraceMissionBridge(b: RetraceMissionBridge | null): void {
  current = b ?? spawnRetraceMissionBridge;
}
