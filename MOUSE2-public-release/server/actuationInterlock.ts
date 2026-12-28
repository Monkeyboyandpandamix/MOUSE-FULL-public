import { validateConnectionString } from "./mavlinkConnection";
import { isSharedVehicleLink } from "./sharedLinks";

/**
 * RI-S10: interlock for experimental closed-loop actuation. Today that is the
 * wind-envelope supervisor (scripts/stabilization_supervisor.py) when started
 * with act=true: it changes flight modes and sends GUIDED position targets.
 * (The old MANUAL_CONTROL stick-correction path was removed, STAB-1.) Allowed only when:
 *  - MOUSE_ENABLE_EXPERIMENTAL_ACTUATION=1 (owner opt-in after SITL validation), or
 *  - the connection is a loopback network link (SITL / a simulator on this machine).
 * Serial links and any network peer are real-vehicle links and are refused by default.
 */
export function experimentalActuationAllowed(connectionString: string, env: NodeJS.ProcessEnv = process.env): { allowed: boolean; reason?: string } {
  if (String(env.MOUSE_ENABLE_EXPERIMENTAL_ACTUATION || "") === "1") return { allowed: true };
  let normalized: string;
  try {
    normalized = validateConnectionString(connectionString);
  } catch (err: any) {
    return { allowed: false, reason: err?.message || "Invalid connection" };
  }
  const m = /^(udp|udpin|udpout|tcp|tcpin):(127\.[0-9.]+|localhost|\[?::1\]?):[0-9]+$/.exec(normalized);
  // A remote-link relay port (REMOTE-LINK-1) or a link-share port (RI-S5b) is on 127.0.0.1 but carries a real drone.
  if (m && !isSharedVehicleLink(normalized)) return { allowed: true };
  return {
    allowed: false,
    reason:
      "Experimental stabilization actuation (wind-envelope supervisor) is disabled for real vehicles. It is allowed against a simulator on 127.0.0.1; " +
      "set MOUSE_ENABLE_EXPERIMENTAL_ACTUATION=1 only after validating it in SITL.",
  };
}

/**
 * Interlock for AI target following (scripts/companion/follow), which flies the
 * vehicle in GUIDED from camera detections. It has been verified in ArduCopter
 * SITL with a simulated target only, not with a real camera, model or airframe.
 * Allowed against a simulator on this machine; a real vehicle (or an onboard
 * companion, whose link cannot be checked from here) needs the owner's opt-in
 * MOUSE_ENABLE_AI_FOLLOW=1 after their own validation.
 */
export function followActuationAllowed(
  mode: "ground" | "companion",
  connectionString: string,
  env: NodeJS.ProcessEnv = process.env,
): { allowed: boolean; reason?: string } {
  if (String(env.MOUSE_ENABLE_AI_FOLLOW || "") === "1") return { allowed: true };
  if (mode === "companion") {
    const url = String(env.MOUSE_FOLLOW_COMPANION_URL || "");
    if (/^https?:\/\/(127\.[0-9.]+|localhost|\[::1\])(:\d+)?\/?$/.test(url)) return { allowed: true };
  } else {
    let normalized: string;
    try {
      normalized = validateConnectionString(connectionString);
    } catch (err: any) {
      return { allowed: false, reason: err?.message || "Invalid connection" };
    }
    // A remote-link relay port (REMOTE-LINK-1) or a link-share port (RI-S5b) is on 127.0.0.1 but carries a real drone.
    if (/^(udp|udpin|udpout|tcp|tcpin):(127\.[0-9.]+|localhost|\[?::1\]?):[0-9]+$/.test(normalized) && !isSharedVehicleLink(normalized)) {
      return { allowed: true };
    }
  }
  return {
    allowed: false,
    reason:
      "AI follow is verified in SITL only and is disabled for real vehicles. It is allowed against a simulator on 127.0.0.1; " +
      "set MOUSE_ENABLE_AI_FOLLOW=1 only after validating your camera, model and airframe (docs/FOLLOW.md).",
  };
}
