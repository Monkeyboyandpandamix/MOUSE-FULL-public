/**
 * Which vehicle adapter serves a drone or a connection (HAL step 2).
 *
 * Order, first match wins:
 *   1. an adapter assigned to the drone (by drone id);
 *   2. an adapter assigned to the connection string (exact, trimmed);
 *   3. an adapter registered for the drone's connection type (`drone.connectionType`);
 *   4. the default adapter (the pymavlink bridges in production).
 *
 * Nothing is chosen from guesses about the hardware: with no assignment and no
 * registered type every vehicle gets the default adapter, which is what the
 * server did before per-drone selection existed. Only the "mavlink" type is
 * registered today, and it is the default adapter itself. Tests inject a fake
 * as the default, or for one connection or drone only.
 */
import type { VehicleAdapter } from "./types";

export interface AdapterTarget {
  droneId?: string | null;
  connectionString?: string | null;
  /** The drone record's connectionType ("mavlink" by default). */
  connectionType?: string | null;
}

export class VehicleAdapterRegistry {
  private defaultAdapter: VehicleAdapter | null = null;
  private readonly byDrone = new Map<string, VehicleAdapter>();
  private readonly byConnection = new Map<string, VehicleAdapter>();
  private readonly byType = new Map<string, () => VehicleAdapter>();

  constructor(private readonly makeDefault: () => VehicleAdapter) {
    this.byType.set("mavlink", () => this.getDefault());
  }

  getDefault(): VehicleAdapter {
    if (!this.defaultAdapter) this.defaultAdapter = this.makeDefault();
    return this.defaultAdapter;
  }

  /** Installs the default adapter (null: back to the built-in default). Returns the previous one. */
  setDefault(adapter: VehicleAdapter | null): VehicleAdapter | null {
    const previous = this.defaultAdapter;
    this.defaultAdapter = adapter;
    return previous;
  }

  /** Assigns an adapter to one drone (null removes it). Returns the previous assignment. */
  assignDrone(droneId: string, adapter: VehicleAdapter | null): VehicleAdapter | null {
    return assign(this.byDrone, key(droneId), adapter);
  }

  /** Assigns an adapter to one connection string (null removes it). Returns the previous assignment. */
  assignConnection(connectionString: string, adapter: VehicleAdapter | null): VehicleAdapter | null {
    return assign(this.byConnection, key(connectionString), adapter);
  }

  /** Registers the adapter for a drone connection type (null removes it; "mavlink" always means the default). */
  registerConnectionType(type: string, factory: (() => VehicleAdapter) | null): void {
    const k = key(type).toLowerCase();
    if (!k || k === "mavlink") return;
    if (factory) this.byType.set(k, factory);
    else this.byType.delete(k);
  }

  resolve(target?: AdapterTarget | string | null): VehicleAdapter {
    const t: AdapterTarget = typeof target === "string" ? { connectionString: target } : target ?? {};
    const drone = key(t.droneId);
    if (drone && this.byDrone.has(drone)) return this.byDrone.get(drone)!;
    const conn = key(t.connectionString);
    if (conn && this.byConnection.has(conn)) return this.byConnection.get(conn)!;
    const type = key(t.connectionType).toLowerCase();
    if (type && this.byType.has(type)) return this.byType.get(type)!();
    return this.getDefault();
  }

  /** Drops every per-drone, per-connection and per-type assignment (the default stays). */
  clearAssignments(): void {
    this.byDrone.clear();
    this.byConnection.clear();
    for (const k of Array.from(this.byType.keys())) if (k !== "mavlink") this.byType.delete(k);
  }
}

function key(v: unknown): string {
  return v === null || v === undefined ? "" : String(v).trim();
}

function assign(map: Map<string, VehicleAdapter>, k: string, adapter: VehicleAdapter | null): VehicleAdapter | null {
  if (!k) throw new Error("an adapter assignment needs a non-empty key");
  const previous = map.get(k) ?? null;
  if (adapter) map.set(k, adapter);
  else map.delete(k);
  return previous;
}
