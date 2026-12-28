/**
 * The result shape the routes' old bridge runners returned
 * (runMavlinkVehicleControl, runMavlinkParamBridge, the airframe runner):
 * `{ ok, data, error }`, with `data` the bridge's parsed output (null when it
 * printed no JSON) and `error` the bridge's error, else its stderr, else a
 * default for output that was not JSON. Routes moved onto the adapter use this
 * so their status codes, messages and response bodies stay exactly as they were.
 */
import type { HalResult } from "./types";

export interface LegacyBridgeResult {
  ok: boolean;
  data: any;
  error: string | null;
}

export function asLegacyResult<T>(r: HalResult<T>, invalidResponse = "Invalid bridge response"): LegacyBridgeResult {
  if (r.ok) {
    const data: any = r.data;
    return { ok: true, data, error: typeof data?.error === "string" && data.error ? data.error : null };
  }
  if (r.reason === "invalid-response") return { ok: false, data: null, error: r.error || invalidResponse };
  return { ok: false, data: r.data ?? null, error: r.error };
}
