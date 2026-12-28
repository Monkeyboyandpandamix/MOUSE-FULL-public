import { lookup } from "dns/promises";
import net from "net";

/**
 * Outbound-fetch guard for user-supplied URLs (RI-SEC1, SSRF).
 * Only HTTPS to an allowlisted host, every resolved address public, every
 * redirect re-validated, and a size cap on the body.
 */
export const DEFAULT_FIRMWARE_HOSTS = [
  "firmware.ardupilot.org",
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
];

export function firmwareAllowedHosts(): string[] {
  const raw = String(process.env.FIRMWARE_ALLOWED_HOSTS || "").trim();
  const extra = raw ? raw.split(",").map((h) => h.trim().toLowerCase()).filter(Boolean) : [];
  return [...DEFAULT_FIRMWARE_HOSTS, ...extra];
}

export function isPrivateAddress(ip: string): boolean {
  const v = net.isIP(ip);
  if (v === 4) {
    const [a, b] = ip.split(".").map(Number);
    return (
      a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 198 && (b === 18 || b === 19)) || a >= 224
    );
  }
  if (v === 6) {
    const s = ip.toLowerCase();
    if (s === "::" || s === "::1") return true;
    if (s.startsWith("::ffff:")) return isPrivateAddress(s.slice(7));
    return /^(fc|fd|fe8|fe9|fea|feb|ff)/.test(s);
  }
  return true; // not an IP at all: treat as unsafe
}

/** Synchronous check usable when storing a URL. */
export function assertAllowedUrlShape(raw: string, allowedHosts: string[]): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error("invalid URL");
  }
  if (u.protocol !== "https:") throw new Error("only https URLs are allowed");
  if (u.username || u.password) throw new Error("credentials in URL are not allowed");
  const host = u.hostname.toLowerCase();
  if (net.isIP(host)) throw new Error("IP-literal hosts are not allowed");
  const ok = allowedHosts.some((h) => host === h || host.endsWith(`.${h}`));
  if (!ok) throw new Error(`host ${host} is not in the allowed list`);
  return u;
}

type Resolver = (host: string) => Promise<string[]>;
const defaultResolver: Resolver = async (host) => (await lookup(host, { all: true })).map((a) => a.address);

export async function guardedFetch(
  raw: string,
  opts: { allowedHosts: string[]; maxBytes: number; maxRedirects?: number; resolver?: Resolver; fetchImpl?: typeof fetch },
): Promise<Buffer> {
  const resolver = opts.resolver ?? defaultResolver;
  const doFetch = opts.fetchImpl ?? fetch;
  let current = raw;
  for (let hop = 0; hop <= (opts.maxRedirects ?? 3); hop++) {
    const u = assertAllowedUrlShape(current, opts.allowedHosts);
    const addrs = await resolver(u.hostname);
    if (!addrs.length || addrs.some(isPrivateAddress)) throw new Error(`host ${u.hostname} resolves to a non-public address`);
    const resp = await doFetch(u.toString(), { redirect: "manual" });
    if (resp.status >= 300 && resp.status < 400) {
      const loc = resp.headers.get("location");
      if (!loc) throw new Error("redirect without location");
      current = new URL(loc, u).toString();
      continue;
    }
    if (!resp.ok) throw new Error(`download failed (${resp.status})`);
    const declared = Number(resp.headers.get("content-length") || 0);
    if (declared > opts.maxBytes) throw new Error(`download exceeds ${opts.maxBytes} bytes`);
    const buf = Buffer.from(await resp.arrayBuffer());
    if (buf.length > opts.maxBytes) throw new Error(`download exceeds ${opts.maxBytes} bytes`);
    return buf;
  }
  throw new Error("too many redirects");
}
