import http from "http";
import tls from "tls";
import net from "net";
import { readFileSync } from "fs";
import { timingSafeEqual } from "crypto";

/**
 * Transport to the onboard follow daemon's control port
 * (scripts/companion/follow/control_port.py), which serves HTTPS only.
 *
 *  - https://host:port: the certificate must be pinned, by its SHA-256
 *    fingerprint (MOUSE_FOLLOW_COMPANION_CERT_SHA256, printed by the daemon) or
 *    through a CA / certificate file (MOUSE_FOLLOW_COMPANION_CA, with the usual
 *    chain and host-name checks), or both. Without either it is refused.
 *  - http://host:port: only for 127.0.0.1 / [::1] (SITL, development).
 *
 * The TLS connection (minimum TLS 1.2) is opened and verified first; only then
 * is the HTTP request, with the bearer token, written to it. A wrong
 * certificate therefore never sees the token.
 */

export class CompanionConfigError extends Error {}
export class CompanionTlsError extends Error {}

export interface CompanionTarget {
  url: string;
  protocol: "http:" | "https:";
  host: string;
  port: number;
  pin?: string; // 64 upper-case hex characters
  caFile?: string;
}

const LOOPBACK = new Set(["127.0.0.1", "::1"]);

/** "AB:CD:..." or "abcd..." -> 64 upper-case hex characters, else null. */
export function normalizeFingerprint(s: string | undefined | null): string | null {
  const hex = String(s ?? "").replace(/[:\s]/g, "").toUpperCase();
  return /^[0-9A-F]{64}$/.test(hex) ? hex : null;
}

export function parseCompanionTarget(env: NodeJS.ProcessEnv = process.env): CompanionTarget {
  const raw = String(env.MOUSE_FOLLOW_COMPANION_URL || "").trim();
  if (!raw) throw new CompanionConfigError("companion mode is not configured (MOUSE_FOLLOW_COMPANION_URL)");
  if (!/^https?:\/\/[A-Za-z0-9.\-\[\]:]+\/?$/.test(raw)) {
    throw new CompanionConfigError("MOUSE_FOLLOW_COMPANION_URL must be https://host:port (or http://127.0.0.1:port for SITL)");
  }
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new CompanionConfigError("MOUSE_FOLLOW_COMPANION_URL is not a valid URL");
  }
  const host = u.hostname.replace(/^\[|\]$/g, "");
  const protocol = u.protocol as "http:" | "https:";
  const port = Number(u.port || (protocol === "https:" ? 443 : 80));
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) throw new CompanionConfigError("MOUSE_FOLLOW_COMPANION_URL needs a host and port");
  const url = `${protocol}//${u.host}`;
  if (protocol === "http:") {
    if (!LOOPBACK.has(host)) {
      throw new CompanionConfigError(
        "refusing plain http to a companion that is not on this machine: use https:// with MOUSE_FOLLOW_COMPANION_CERT_SHA256 or MOUSE_FOLLOW_COMPANION_CA (docs/FOLLOW.md)",
      );
    }
    return { url, protocol, host, port };
  }
  const pinRaw = String(env.MOUSE_FOLLOW_COMPANION_CERT_SHA256 || "").trim();
  const caFile = String(env.MOUSE_FOLLOW_COMPANION_CA || "").trim() || undefined;
  let pin: string | undefined;
  if (pinRaw) {
    const p = normalizeFingerprint(pinRaw);
    if (!p) throw new CompanionConfigError("MOUSE_FOLLOW_COMPANION_CERT_SHA256 must be a SHA-256 fingerprint (64 hex digits, colons optional)");
    pin = p;
  }
  if (!pin && !caFile) {
    throw new CompanionConfigError(
      "the companion certificate is not pinned: set MOUSE_FOLLOW_COMPANION_CERT_SHA256 (the fingerprint the companion prints) or MOUSE_FOLLOW_COMPANION_CA",
    );
  }
  return { url, protocol, host, port, pin, caFile };
}

function pinMatches(pin: string, presented: string | undefined): boolean {
  const got = normalizeFingerprint(presented);
  if (!got) return false;
  return timingSafeEqual(Buffer.from(got), Buffer.from(pin));
}

/** Open a TLS connection and verify the companion's certificate before anything is sent. */
export function connectVerified(target: CompanionTarget, timeoutMs: number): Promise<tls.TLSSocket> {
  let ca: Buffer | undefined;
  if (target.caFile) {
    try {
      ca = readFileSync(target.caFile);
    } catch {
      return Promise.reject(new CompanionConfigError(`cannot read MOUSE_FOLLOW_COMPANION_CA (${target.caFile})`));
    }
  }
  return new Promise((resolve, reject) => {
    const sock = tls.connect({
      host: target.host,
      port: target.port,
      servername: net.isIP(target.host) ? undefined : target.host,
      minVersion: "TLSv1.2",
      // With a CA file the normal chain + host-name checks apply; with only a
      // fingerprint the chain is not trusted, the pin below is the check.
      rejectUnauthorized: Boolean(ca),
      ca,
    });
    let done = false;
    const fail = (err: Error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.destroy();
      reject(err);
    };
    const timer = setTimeout(() => fail(Object.assign(new Error("timeout"), { name: "AbortError" })), timeoutMs);
    sock.once("error", (err: any) => {
      const code = String(err?.code || "");
      if (/CERT|SELF_SIGNED|UNABLE_TO|ERR_TLS|HOSTNAME|ALTNAME/i.test(code)) fail(new CompanionTlsError(`companion certificate rejected (${code})`));
      else fail(err);
    });
    sock.once("secureConnect", () => {
      if (done) return;
      if (ca && !sock.authorized) return fail(new CompanionTlsError("companion certificate is not trusted by MOUSE_FOLLOW_COMPANION_CA"));
      if (target.pin && !pinMatches(target.pin, sock.getPeerCertificate()?.fingerprint256)) {
        return fail(new CompanionTlsError("companion certificate does not match MOUSE_FOLLOW_COMPANION_CERT_SHA256"));
      }
      done = true;
      clearTimeout(timer);
      sock.removeAllListeners("error");
      resolve(sock);
    });
  });
}

export interface CompanionResponse {
  status: number;
  text: string;
}

/** One request to the companion (no redirects, 64 KiB response cap). */
export async function companionHttp(
  target: CompanionTarget,
  req: { method: "GET" | "POST"; path: string; headers: Record<string, string>; body?: string; timeoutMs: number },
): Promise<CompanionResponse> {
  const started = Date.now();
  const sock = target.protocol === "https:" ? await connectVerified(target, req.timeoutMs) : null;
  const remaining = Math.max(500, req.timeoutMs - (Date.now() - started));
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { ...req.headers, host: target.url.replace(/^https?:\/\//, "") };
    if (req.body !== undefined) headers["content-length"] = String(Buffer.byteLength(req.body));
    const r = http.request({
      method: req.method,
      path: req.path,
      headers,
      ...(sock ? { createConnection: () => sock } : { host: target.host, port: target.port, agent: false }),
    });
    const timer = setTimeout(() => r.destroy(Object.assign(new Error("timeout"), { name: "AbortError" })), remaining);
    r.on("response", (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (c: Buffer) => {
        size += c.length;
        if (size > 64 * 1024) {
          r.destroy(new Error("response too large"));
          return;
        }
        chunks.push(c);
      });
      res.on("end", () => {
        clearTimeout(timer);
        resolve({ status: res.statusCode || 0, text: Buffer.concat(chunks).toString("utf8") });
        sock?.end();
      });
      res.on("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
    });
    r.on("error", (e) => {
      clearTimeout(timer);
      sock?.destroy();
      reject(e);
    });
    if (req.body !== undefined) r.write(req.body);
    r.end();
  });
}
