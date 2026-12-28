/**
 * Upper bound for a takeoff altitude sent to a vehicle (metres above home).
 *
 * Takeoff altitudes reach the server from the command dispatcher, the vehicle
 * action route and automation scripts (`takeoff(N)` in the script text), and
 * were only checked for being positive: `takeoff(5000)` was sent as is.
 * The default is 120 m (400 ft, the usual small-UAS ceiling, and the default
 * `maxAltitude` of a drone record). Set MOUSE_MAX_TAKEOFF_ALT_M for operations
 * authorised to go higher.
 */
export const DEFAULT_MAX_TAKEOFF_ALT_M = 120;

export function maxTakeoffAltitudeM(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.MOUSE_MAX_TAKEOFF_ALT_M);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_MAX_TAKEOFF_ALT_M;
}

/** null when acceptable, otherwise the reason it is refused. */
export function takeoffAltitudeError(altitude: unknown, env: NodeJS.ProcessEnv = process.env): string | null {
  const alt = Number(altitude);
  if (altitude === null || altitude === "" || !Number.isFinite(alt) || alt <= 0) {
    return "altitude must be a positive number for takeoff";
  }
  const max = maxTakeoffAltitudeM(env);
  if (alt > max) {
    return `takeoff altitude ${alt} m is above the ${max} m limit (MOUSE_MAX_TAKEOFF_ALT_M)`;
  }
  return null;
}
