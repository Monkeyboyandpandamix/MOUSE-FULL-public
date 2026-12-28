/**
 * Hardware abstraction layer: the vehicle adapters the routes use.
 *
 * getVehicleAdapter(target) picks the adapter for a drone or a connection
 * (server/hal/registry.ts); with no assignment that is the default adapter,
 * the pymavlink bridges. registerRoutes() installs the default with the
 * server's vehicle-control runner; tests swap in a FakeVehicleAdapter with
 * setVehicleAdapter(), or for one connection with vehicleAdapters.assignConnection().
 */
import { BridgeVehicleAdapter } from "./bridgeAdapter";
import { PYTHON_EXEC, SCRIPTS_DIR } from "../pythonEnv";
import { VehicleAdapterRegistry, type AdapterTarget } from "./registry";
import type { VehicleAdapter } from "./types";

export * from "./types";
export * from "./capabilities";
export * from "./profile";
export { BridgeVehicleAdapter, DEFAULT_TIMEOUTS_S, toResult, vehicleActionArgs, identityFromHeartbeat, firmwareInfoFromIdentity } from "./bridgeAdapter";
export type { BridgeAdapterOptions, VehicleControlRunner } from "./bridgeAdapter";
export { FakeVehicleAdapter } from "./fakeAdapter";
export type { FakeVehicleOptions, MissionValidator } from "./fakeAdapter";
export { VehicleAdapterRegistry } from "./registry";
export type { AdapterTarget } from "./registry";
export { asLegacyResult } from "./legacy";
export type { LegacyBridgeResult } from "./legacy";

export const vehicleAdapters = new VehicleAdapterRegistry(
  () => new BridgeVehicleAdapter({ pythonExec: PYTHON_EXEC, scriptsDir: SCRIPTS_DIR }),
);

/** The adapter for a drone or connection (a bare string is a connection); the default with no target. */
export function getVehicleAdapter(target?: AdapterTarget | string | null): VehicleAdapter {
  return vehicleAdapters.resolve(target);
}

/** Installs the default adapter (null: back to the default bridge adapter). Returns the previous one. */
export function setVehicleAdapter(adapter: VehicleAdapter | null): VehicleAdapter | null {
  return vehicleAdapters.setDefault(adapter);
}
