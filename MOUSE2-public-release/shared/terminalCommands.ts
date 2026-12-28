// The terminal commands the backend can run (TERM-PRESETS).
//
// One parser for both sides: the server dispatches what parseTerminalCommand
// accepts (server/routes/commands.ts), and the Terminal Commands panel shows
// and saves only what it accepts (isBackendSupportedTerminalCommand), so the
// panel can never offer a command the server would refuse as unsupported.

/** MAVLink parameter ids: up to 16 characters, upper-case letters, digits and "_" (as the parameter routes check). */
export const PARAM_NAME_RE = /^[A-Z0-9_]{1,16}$/;

/** A plain decimal number (no hex, no Infinity/NaN, no placeholders). */
const NUMBER_RE = /^[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?$/;

export const UNSUPPORTED_TERMINAL_COMMAND =
  "Unsupported command. This command is disabled until a safe backend implementation is available.";

export type ParsedTerminalCommand =
  | {
      ok: true;
      type: string;
      payload: Record<string, unknown>;
      /** Reads from the vehicle without changing it (does not need or take the command lease). */
      readOnly: boolean;
      /** A parameter read or write: needs the parameter panel's permissions as well as run_terminal. */
      parameter: boolean;
    }
  | { ok: false; error: string };

const unsupported = (): ParsedTerminalCommand => ({ ok: false, error: UNSUPPORTED_TERMINAL_COMMAND });
const command = (type: string, payload: Record<string, unknown> = {}): ParsedTerminalCommand => ({
  ok: true,
  type,
  payload,
  readOnly: false,
  parameter: false,
});

/** Shell-looking tails the old presets append ("&& sleep 2 && echo 'done'"); they are not run. */
const COSMETIC_TAIL = /^(?:sleep\s+\d+(?:\.\d+)?|echo\s+'[^']*')$/i;

function parseParamCommand(text: string): ParsedTerminalCommand {
  const m = text.match(/^mavlink_shell\s+'param\s+(set|show)\s+([^\s']+)(?:\s+([^\s']+))?\s*'$/i);
  if (!m) {
    return {
      ok: false,
      error: "A terminal parameter command must be one \"param set NAME VALUE\" or \"param show NAME\" (no wildcards, no chains)",
    };
  }
  const verb = m[1].toLowerCase();
  const name = m[2].toUpperCase();
  if (!PARAM_NAME_RE.test(name)) {
    return { ok: false, error: "parameter name must be 1-16 characters A-Z, 0-9 or _" };
  }
  if (verb === "show") {
    if (m[3] !== undefined) return { ok: false, error: "param show takes one parameter name" };
    return { ok: true, type: "param_show", payload: { name }, readOnly: true, parameter: true };
  }
  const rawValue = m[3];
  const value = Number(rawValue);
  if (rawValue === undefined || !NUMBER_RE.test(rawValue) || !Number.isFinite(value)) {
    return { ok: false, error: "param set needs a numeric value" };
  }
  return { ok: true, type: "param_set", payload: { name, value }, readOnly: false, parameter: true };
}

function parseSingle(text: string): ParsedTerminalCommand {
  if (/^mavlink_shell\s+'arm throttle'$/i.test(text)) return command("arm");
  if (/^mavlink_shell\s+'disarm(?: force)?'$/i.test(text)) return command("disarm");
  if (/^mavlink_shell\s+'reboot'$/i.test(text)) return command("reboot");
  const mode = text.match(/^mavlink_shell\s+'mode\s+([a-z0-9_]+)'$/i);
  if (mode) return command("set_mode", { mode: mode[1].toUpperCase() });
  if (/^mavlink_shell\s+'servo set 9 2000'$/i.test(text)) return command("gripper_open");
  if (/^mavlink_shell\s+'servo set 9 1000'$/i.test(text)) return command("gripper_close");
  const gimbal = text.match(/^mavlink_shell\s+'gimbal pitch\s+(-?\d+(?:\.\d+)?)'$/i);
  if (gimbal) return command("gimbal", { pitch: Number(gimbal[1]) });
  const ekf = text.match(/^mavlink_shell\s+'ekf source set\s+([123])'$/i);
  if (ekf) return command("ekf_source_set", { set: Number(ekf[1]) });
  // The altitude is checked (takeoffAltitudeError) where the command runs; "takeoff 0" is refused there.
  const takeoff = text.match(/^mavlink_shell\s+'takeoff\s+(\d+(?:\.\d+)?)'$/i);
  if (takeoff) return command("takeoff", { altitude: Number(takeoff[1]) });
  return unsupported();
}

export function parseTerminalCommand(raw: unknown): ParsedTerminalCommand {
  const text = String(raw ?? "").trim();
  if (!text || text.includes("|")) return unsupported();

  // Parameter commands stand alone: a chain would run only its first write.
  if (/mavlink_shell\s+'\s*param\b/i.test(text)) return parseParamCommand(text);

  // Compound takeoff: "mavlink_shell 'mode guided' && mavlink_shell 'takeoff N'" (the takeoff action sets GUIDED itself).
  const guidedTakeoff = text.match(/^mavlink_shell\s+'mode guided'\s*&&\s*(mavlink_shell\s+'takeoff\s+\d+(?:\.\d+)?')$/i);
  if (guidedTakeoff) return parseSingle(guidedTakeoff[1]);

  const segments = text.split(/&&|;/).map((s) => s.trim());
  if (segments.length > 1) {
    // "X && sleep 2 && echo 'done'": X runs, the cosmetic tail does not. Anything else in a chain is refused.
    if (!segments.slice(1).every((s) => COSMETIC_TAIL.test(s))) return unsupported();
  }
  return parseSingle(segments[0]);
}

/** Whether the backend can run `command` (what the Terminal Commands panel may show, save and send). */
export function isBackendSupportedTerminalCommand(command: unknown): boolean {
  return parseTerminalCommand(command).ok;
}

/**
 * Whether the vehicle's readback of a parameter matches the value written.
 * MAVLink carries parameter values as float32, so compare at float32 precision.
 */
export function paramReadbackMatches(requested: number, readback: number): boolean {
  if (!Number.isFinite(requested) || !Number.isFinite(readback)) return false;
  return Math.abs(Math.fround(requested) - Math.fround(readback)) <= 1e-6 * Math.max(1, Math.abs(requested));
}
