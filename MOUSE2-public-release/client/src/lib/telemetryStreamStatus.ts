/** Mirror of server/services/telemetryStream.ts StreamStatus (GET /api/telemetry/streams). */
export interface TelemetryStreamStatus {
  droneId: string;
  connectionString: string;
  running: boolean;
  startedAt: number;
  lastRowAt: number | null;
  rows: number;
  restarts: number;
  lastError: string | null;
}

export type FeedTone = "ok" | "warn" | "off";

/** A row older than this means the server geofence is not seeing the vehicle. */
export const FEED_STALE_MS = 3000;

/**
 * What the operator needs to know about the server geofence feed for a drone:
 * is the server actually receiving positions right now?
 */
export function describeFeed(status: TelemetryStreamStatus | null | undefined, now: number): { label: string; tone: FeedTone } {
  if (!status) return { label: "Off: the server geofence is not receiving this drone's position", tone: "off" };
  if (status.lastRowAt != null && now - status.lastRowAt <= FEED_STALE_MS) {
    return { label: `Live: ${status.rows} positions received`, tone: "ok" };
  }
  if (status.lastError) return { label: `No data: ${status.lastError}`, tone: "warn" };
  if (status.lastRowAt == null) return { label: status.running ? "Connecting…" : "Waiting to restart…", tone: "warn" };
  return { label: `Stale: last position ${Math.round((now - status.lastRowAt) / 1000)} s ago`, tone: "warn" };
}
