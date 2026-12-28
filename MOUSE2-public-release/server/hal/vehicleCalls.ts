/**
 * Vehicle calls for the route modules, through the vehicle adapter chosen for
 * the connection (server/hal). Each returns the `{ ok, data, error }` shape of
 * the bridge runners the routes used before (runMavlinkParamBridge,
 * runMavlinkVehicleControl), so the routes' responses are unchanged.
 */
import { asLegacyResult, getVehicleAdapter, type LegacyBridgeResult, type VehicleAction } from "./index";

export async function getParamVia(connectionString: string, name: string, timeoutS: number): Promise<LegacyBridgeResult> {
  return asLegacyResult(await getVehicleAdapter({ connectionString }).getParam(connectionString, name, { timeoutS }));
}

export async function setParamVia(connectionString: string, name: string, value: number, timeoutS: number): Promise<LegacyBridgeResult> {
  return asLegacyResult(await getVehicleAdapter({ connectionString }).setParam(connectionString, name, value, { timeoutS }));
}

export async function vehicleCommandVia(connectionString: string, command: VehicleAction, timeoutS: number): Promise<LegacyBridgeResult> {
  return asLegacyResult(await getVehicleAdapter({ connectionString }).sendCommand(connectionString, command, { timeoutS }));
}

/** Succeeds only on an autopilot heartbeat that says "disarmed" (mavlink_vehicle_control.py require_disarmed). */
export function requireDisarmedVia(connectionString: string, timeoutS = 4): Promise<LegacyBridgeResult> {
  return vehicleCommandVia(connectionString, { action: "require_disarmed" }, timeoutS);
}
