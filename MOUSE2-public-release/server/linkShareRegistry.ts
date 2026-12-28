// Registry of shared links (RI-S5b), kept free of other server imports so the
// bridge spawner, the interlocks and the lease code can all read it.
//
// A shared link is an exclusive vehicle link (serial port, single-client TCP,
// UDP listener) owned by one scripts/mavlink_link_share.py process, which serves
// it to any number of local programs on tcp:127.0.0.1:<port>. While a share is
// ready, every bridge started with `--connection <that link>` is pointed at the
// share's port instead (see server/bridge.ts), so the telemetry stream, commands
// and a persistent manual-control session can all run at once.

import { connectionIdentity } from "./mavlinkConnection";

export interface ShareEntry {
  /** connectionIdentity() of the exclusive link. */
  identity: string;
  /** The link as given (validated), passed to the share process. */
  connectionString: string;
  port: number;
  ready: boolean;
}

const byIdentity = new Map<string, ShareEntry>();

export function registerShare(e: ShareEntry): void {
  byIdentity.set(e.identity, e);
}

export function unregisterShare(identity: string): void {
  byIdentity.delete(identity);
}

export function shareFor(connectionString: string): ShareEntry | null {
  const id = connectionIdentity(connectionString);
  return (id && byIdentity.get(id)) || null;
}

export function allShares(): ShareEntry[] {
  return Array.from(byIdentity.values());
}

/** The local address a ready share serves the link on. */
export function sharePortConnection(port: number): string {
  return `tcp:127.0.0.1:${port}`;
}

function loopbackTcpPort(validated: string): number | null {
  const m = /^tcp:(127\.0\.0\.1|localhost):([0-9]{1,5})$/.exec(String(validated || "").trim());
  return m ? Number(m[2]) : null;
}

/** Is this (validated) string the local port of a share? Then it carries a real vehicle. */
export function isLinkSharePort(validated: string): boolean {
  const port = loopbackTcpPort(validated);
  return port !== null && allShares().some((e) => e.port === port);
}

/** The exclusive link behind a share port, or null. Used so the lease cannot be dodged by naming the port. */
export function shareSourceOf(connectionString: string): string | null {
  const port = loopbackTcpPort(connectionString);
  if (port === null) return null;
  const e = allShares().find((s) => s.port === port);
  return e ? e.connectionString : null;
}

/**
 * The link a bridge should open: the share's port when `validated` names a link
 * with a ready share, otherwise `validated` unchanged.
 */
export function redirectToShare(validated: string): string {
  const e = shareFor(validated);
  return e && e.ready ? sharePortConnection(e.port) : validated;
}

/** Test seam. */
export function __clearSharesForTests(): void {
  byIdentity.clear();
}
