import { connectionIdentity } from "../mavlinkConnection";
import { restartTelemetryStreamsOnLinks } from "./telemetryStream";
import { activeManualSessions, stopManualSession } from "./manualControlSession";
import { listFollowSessions, stopGroundFollow } from "./followService";
import { listSupervisorSessions, stopSupervisor } from "./stabilizationSupervisor";

/**
 * RI-S9b: after the vehicle on a link starts signing with a new key, every
 * long-lived bridge on that link must stop using the old one, or the vehicle
 * ignores it. A bridge gets its key when it starts (server/bridge.ts), so:
 *  - telemetry streams are restarted (they come back by themselves);
 *  - a persistent manual-control session is closed; the next stick input
 *    opens a new one with the new key, as after an idle timeout;
 *  - ground follow and the stabilizer supervisor are stopped with the reason
 *    "signing_key_changed" and are not restarted automatically: both steer the
 *    vehicle, so the operator starts them again. The vehicle is disarmed when
 *    a key is changed (the signing script and ArduPilot refuse it while armed),
 *    and with the old key their commands would be ignored anyway.
 * One-shot bridges read the key each time they start and need nothing.
 */
export interface KeyChangeRestart {
  streams: string[];
  manualControlClosed: number;
  stoppedFollow: string[];
  stoppedSupervisor: string[];
}

export const KEY_CHANGED_REASON = "signing_key_changed";

function identityOf(conn: string): string {
  try {
    return connectionIdentity(conn) || conn;
  } catch {
    return conn;
  }
}

export function restartBridgesAfterKeyChange(links: Iterable<string>): KeyChangeRestart {
  const list = Array.from(links);
  const wanted = new Set(list.map(identityOf));
  const on = (conn: string) => wanted.has(identityOf(conn));

  const streams = restartTelemetryStreamsOnLinks(list);

  let manualControlClosed = 0;
  for (const conn of activeManualSessions()) {
    if (!on(conn)) continue;
    stopManualSession(conn);
    manualControlClosed += 1;
  }

  const stoppedFollow: string[] = [];
  for (const f of listFollowSessions()) {
    if (f.mode !== "ground" || !f.running || !on(f.connectionString)) continue;
    if (stopGroundFollow(f.connectionString, KEY_CHANGED_REASON)) stoppedFollow.push(f.droneId || f.connectionString);
  }

  const stoppedSupervisor: string[] = [];
  for (const s of listSupervisorSessions()) {
    if (!s.running || !on(s.connectionString)) continue;
    if (stopSupervisor(s.connectionString, KEY_CHANGED_REASON)) stoppedSupervisor.push(s.droneId || s.connectionString);
  }

  return { streams, manualControlClosed, stoppedFollow, stoppedSupervisor };
}
