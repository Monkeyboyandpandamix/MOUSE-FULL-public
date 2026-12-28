import net from "net";
import os from "os";
import { isPrivateAddress } from "./netGuard";

/**
 * RI-S9: validation of MAVLink connection strings that arrive in requests and
 * are handed to pymavlink's `mavutil.mavlink_connection`.
 *
 * Unvalidated, that function opens almost anything: any file (as a log to
 * replay), any device node, a TCP/UDP socket to any host on the internet, or a
 * listener on any interface. Accepted forms:
 *
 *   serial:/dev/ttyACM0:57600   /dev/ttyUSB0   /dev/ttyACM0,115200   COM3   COM3:57600
 *   udp:HOST:PORT    udpin:HOST:PORT    (listen; HOST must be a local address or 0.0.0.0)
 *   udpout:HOST:PORT  tcp:HOST:PORT     (connect; HOST must be an IP on a private,
 *                                        loopback or link-local network, or listed in
 *                                        MOUSE_MAVLINK_ALLOWED_HOSTS)
 *   tcpin:HOST:PORT                     (listen; same rule as udpin)
 *
 * `udp:HOST:PORT` means "listen on HOST" to pymavlink. The UI builds
 * `udp:<drone IP>:14550`, which can only fail to bind; when HOST is not one of
 * this machine's addresses it is rewritten to `udpout:` (send to the drone),
 * which is what the UI means.
 */

export class ConnectionStringError extends Error {}

const SERIAL_DEVICE = /^\/dev\/(tty[A-Za-z]*[0-9A-Za-z._-]*|cu\.[A-Za-z0-9._-]+|serial\/by-(id|path)\/[A-Za-z0-9:._+-]+|serial[0-9]+)$/;
const WINDOWS_COM = /^COM[0-9]{1,3}$/i;
const BAUDS = new Set([9600, 19200, 38400, 57600, 111100, 115200, 230400, 256000, 460800, 500000, 921600, 1500000, 2000000]);

export function isSerialDevicePath(p: string): boolean {
  const s = String(p || "");
  if (s.includes("..")) return false;
  return SERIAL_DEVICE.test(s) || WINDOWS_COM.test(s);
}

function checkBaud(raw: string | undefined): number | null {
  if (raw === undefined || raw === "") return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || !BAUDS.has(n)) throw new ConnectionStringError(`Unsupported baud rate '${raw}'`);
  return n;
}

function checkPort(raw: string): number {
  const n = Number(raw);
  if (!/^[0-9]{1,5}$/.test(raw) || n < 1 || n > 65535) throw new ConnectionStringError(`Invalid port '${raw}'`);
  return n;
}

export function localAddresses(): Set<string> {
  const out = new Set<string>(["0.0.0.0", "127.0.0.1", "::", "::1", "localhost"]);
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) out.add(a.address);
  }
  return out;
}

function allowedRemoteHosts(): Set<string> {
  return new Set(
    String(process.env.MOUSE_MAVLINK_ALLOWED_HOSTS || "")
      .split(",")
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean),
  );
}

function checkRemoteHost(host: string): void {
  const h = host.toLowerCase();
  if (allowedRemoteHosts().has(h)) return;
  if (h === "localhost") return;
  if (!net.isIP(h)) {
    throw new ConnectionStringError(`Host '${host}' must be an IP address, or be listed in MOUSE_MAVLINK_ALLOWED_HOSTS`);
  }
  // isPrivateAddress() is true for loopback, RFC1918, CGNAT, link-local and ULA,
  // i.e. the networks a drone, radio bridge or SITL actually lives on.
  if (h === "0.0.0.0" || h === "::" || !isPrivateAddress(h)) {
    throw new ConnectionStringError(`Host '${host}' is not on a local network; add it to MOUSE_MAVLINK_ALLOWED_HOSTS to allow it`);
  }
}

function splitHostPort(rest: string): { host: string; port: string } {
  const m = /^\[([0-9a-fA-F:]+)\]:([0-9]+)$/.exec(rest) || /^([A-Za-z0-9.-]+):([0-9]+)$/.exec(rest);
  if (!m) throw new ConnectionStringError(`Expected HOST:PORT, got '${rest}'`);
  return { host: m[1], port: m[2] };
}

/**
 * Validate (and, for `udp:` to a remote host, normalize) a connection string.
 * Returns the string to pass to pymavlink. Throws ConnectionStringError.
 */
export function validateConnectionString(input: string, locals: Set<string> = localAddresses()): string {
  const s = String(input ?? "").trim();
  if (!s) throw new ConnectionStringError("Connection string is required");
  if (s.length > 200 || /[\s\u0000-\u001f]/.test(s)) throw new ConnectionStringError("Connection string has invalid characters");

  const scheme = /^([a-z]+):(.*)$/.exec(s);
  if (scheme && !WINDOWS_COM.test(scheme[1])) {
    const [, kind, rest] = scheme;
    if (kind === "serial") {
      // serial:/dev/ttyACM0:57600 or serial:COM3:57600
      const idx = rest.lastIndexOf(":");
      const dev = idx > 0 && /^[0-9]+$/.test(rest.slice(idx + 1)) ? rest.slice(0, idx) : rest;
      const baud = idx > 0 && dev !== rest ? rest.slice(idx + 1) : undefined;
      if (!isSerialDevicePath(dev)) throw new ConnectionStringError(`'${dev}' is not a serial device`);
      checkBaud(baud);
      return s;
    }
    if (kind === "udp" || kind === "udpin" || kind === "tcpin" || kind === "udpout" || kind === "tcp" || kind === "udpbcast") {
      const { host, port } = splitHostPort(rest);
      checkPort(port);
      if (kind === "udpin" || kind === "tcpin") {
        if (!locals.has(host)) throw new ConnectionStringError(`Cannot listen on '${host}': not an address of this machine`);
        return s;
      }
      if (kind === "udp") {
        if (locals.has(host)) return s;
        checkRemoteHost(host);
        return `udpout:${host}:${port}`;
      }
      if (kind === "udpbcast") {
        if (!net.isIPv4(host) || !isPrivateAddress(host)) throw new ConnectionStringError("Broadcast address must be a private IPv4 address");
        return s;
      }
      checkRemoteHost(host);
      return s;
    }
    throw new ConnectionStringError(`Unsupported connection type '${kind}'`);
  }

  // Bare device, optionally with ",baud" (pymavlink form) or ":baud" (COM3:57600).
  const m = /^(.+?)(?:[,:]([0-9]+))?$/.exec(s)!;
  if (!isSerialDevicePath(m[1])) {
    throw new ConnectionStringError(`'${m[1]}' is not a serial device or a udp/tcp address`);
  }
  checkBaud(m[2]);
  return s;
}

/** Find `--connection X` / `--connection=X` in argv and validate it in place. */
export function validateConnectionArgs(args: readonly string[]): string[] {
  const out = [...args];
  for (let i = 0; i < out.length; i++) {
    const a = String(out[i]);
    if (a === "--connection" && i + 1 < out.length) {
      out[i + 1] = validateConnectionString(String(out[i + 1]));
      i++;
    } else if (a.startsWith("--connection=")) {
      out[i] = `--connection=${validateConnectionString(a.slice("--connection=".length))}`;
    }
  }
  return out;
}

/**
 * The link a connection string names, for keying per-drone state such as the
 * command lease. Equivalent spellings that pymavlink opens as the same link map
 * to one key: `udp:<remote>` and `udpout:<remote>`, a serial device with or
 * without `serial:` and with any baud, `localhost` and `127.0.0.1`, host case.
 * A string that fails validation is returned trimmed (it can never reach a
 * bridge, so it needs no canonical form).
 */
export function connectionIdentity(input: string): string {
  const raw = String(input ?? "").trim();
  if (!raw) return "";
  let v: string;
  try {
    v = validateConnectionString(raw);
  } catch {
    return raw;
  }
  const netForm = /^(udp|udpin|udpout|tcp|tcpin|udpbcast):(.*)$/.exec(v);
  if (netForm) {
    let kind = netForm[1];
    const { host, port } = splitHostPort(netForm[2]);
    let h = host.toLowerCase();
    if (h === "localhost") h = "127.0.0.1";
    // A udp: string that survived validation names a local address, i.e. a listener.
    if (kind === "udp") kind = "udpin";
    return `${kind}:${h}:${Number(port)}`;
  }
  if (v.startsWith("serial:")) {
    const rest = v.slice("serial:".length);
    const idx = rest.lastIndexOf(":");
    const dev = idx > 0 && /^[0-9]+$/.test(rest.slice(idx + 1)) ? rest.slice(0, idx) : rest;
    return WINDOWS_COM.test(dev) ? dev.toUpperCase() : dev;
  }
  const m = /^(.+?)(?:[,:]([0-9]+))?$/.exec(v)!;
  return WINDOWS_COM.test(m[1]) ? m[1].toUpperCase() : m[1];
}
