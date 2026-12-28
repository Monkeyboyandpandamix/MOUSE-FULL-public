import { createHash, randomBytes, timingSafeEqual } from "crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import path from "path";

/**
 * Remote-link device registry (REMOTE-LINK-1).
 *
 * An admin creates an enrollment for a drone: a one-time code with a short
 * expiry. The companion computer on that drone exchanges the code (once) for a
 * per-device credential, which it then uses to open the outbound relay link.
 *
 * Only SHA-256 hashes of codes and credential secrets are stored. Both are
 * random (100 and 256 bits), so a plain hash is enough: there is nothing to
 * guess from it that is cheaper than guessing the value. Comparisons are
 * constant-time. Every change, and every refused attempt, is appended to an
 * audit log (no secrets in it).
 *
 * State lives in DATA_DIR/remote_link.json (mode 0600, written by rename) and
 * the audit log in DATA_DIR/remote_link_audit.jsonl. One server per DATA_DIR,
 * as for accounts and sessions.
 */

export const CREDENTIAL_PREFIX = "mrl1";
const CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"; // Crockford base32
const CODE_LEN = 20; // 100 bits
export const ENROLLMENT_TTL_DEFAULT_MIN = 15;
export const ENROLLMENT_TTL_MAX_MIN = 60;
const DAY_MS = 24 * 3600_000;
export const DEFAULT_PORT_BASE = 47100;
export const DEFAULT_PORT_COUNT = 100;

export interface EnrollmentRecord {
  id: string;
  droneId: string;
  deviceName: string;
  codeHash: string;
  createdAt: string;
  createdBy: string;
  expiresAt: string;
  usedAt: string | null;
  usedByDeviceId: string | null;
  cancelledAt: string | null;
}

export interface DeviceRecord {
  id: string;
  droneId: string;
  name: string;
  secretHash: string;
  /** Set by a rotation; becomes the secret the first time the device uses it. */
  pendingSecretHash: string | null;
  localPort: number;
  createdAt: string;
  enrolledBy: string;
  enrolledFrom: string;
  rotatedAt: string | null;
  /** When the credential in use was issued: enrollment, or the last completed rotation. */
  credentialSetAt?: string | null;
  revokedAt: string | null;
  revokedBy: string | null;
  revokeReason: string | null;
  lastConnectedAt: string | null;
  lastAddress: string | null;
}

/** What the API shows: never a hash. */
export type PublicDevice = Omit<DeviceRecord, "secretHash" | "pendingSecretHash"> & { rotationPending: boolean; credentialIssuedAt: string };

/**
 * When the credential a device uses now was issued. Records from before
 * credentialSetAt existed: a finished rotation counts from when it started
 * (it cannot have completed earlier), else from enrollment.
 */
export function credentialIssuedAt(d: Pick<DeviceRecord, "rotatedAt" | "createdAt"> & { credentialSetAt?: string | null; pendingSecretHash?: string | null }): string {
  if (d.credentialSetAt) return d.credentialSetAt;
  if (d.rotatedAt && !d.pendingSecretHash) return d.rotatedAt;
  return d.createdAt;
}

export interface AuthOptions {
  /**
   * Refuse a credential issued longer ago than this (remote-link policy
   * shortCodes: 30 days plus 7 days of grace). Unset: no age limit.
   */
  maxCredentialAgeMs?: number | null;
}
export type PublicEnrollment = Omit<EnrollmentRecord, "codeHash"> & { state: "pending" | "used" | "expired" | "cancelled" };

export interface AuditEntry {
  at: string;
  event: string;
  actor: string;
  deviceId?: string;
  droneId?: string;
  enrollmentId?: string;
  address?: string;
  detail?: string;
}

interface StoreFile {
  version: 1;
  enrollments: EnrollmentRecord[];
  devices: DeviceRecord[];
}

export class RemoteLinkStoreError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

function sha256(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function hashHex(value: string): string {
  return sha256(value).toString("hex");
}

/** Constant-time comparison of two hex SHA-256 hashes. */
function hashEquals(aHex: string | null | undefined, b: Buffer): boolean {
  if (!aHex || aHex.length !== 64) {
    // Same work either way.
    timingSafeEqual(b, b);
    return false;
  }
  return timingSafeEqual(Buffer.from(aHex, "hex"), b);
}

function randomCode(): string {
  const bytes = randomBytes(CODE_LEN);
  let s = "";
  for (let i = 0; i < CODE_LEN; i++) s += CODE_ALPHABET[bytes[i] & 31];
  return s;
}

/** Codes are shown in groups of five; case, dashes, spaces and the usual misreadings (O, I, L) are forgiven. */
export function normalizeEnrollmentCode(raw: unknown): string {
  return String(raw ?? "")
    .toUpperCase()
    .replace(/[\s-]/g, "")
    .replace(/O/g, "0")
    .replace(/[IL]/g, "1");
}

export function formatEnrollmentCode(code: string): string {
  return code.match(/.{1,5}/g)!.join("-");
}

/** `mrl1_<deviceId>_<secret>`; null if it is not shaped like one. */
export function parseCredential(raw: unknown): { deviceId: string; secret: string } | null {
  const m = /^mrl1_([0-9a-f]{16})_([A-Za-z0-9_-]{43})$/.exec(String(raw ?? "").trim());
  return m ? { deviceId: m[1], secret: m[2] } : null;
}

function newSecret(): string {
  return randomBytes(32).toString("base64url");
}

export interface StoreOptions {
  now?: () => number;
  portBase?: number;
  portCount?: number;
}

export class RemoteLinkStore {
  private readonly file: string;
  private readonly auditFile: string;
  private readonly now: () => number;
  readonly portBase: number;
  readonly portCount: number;
  private data: StoreFile;

  constructor(readonly dir: string, opts: StoreOptions = {}) {
    this.file = path.join(dir, "remote_link.json");
    this.auditFile = path.join(dir, "remote_link_audit.jsonl");
    this.now = opts.now ?? Date.now;
    this.portBase = opts.portBase ?? DEFAULT_PORT_BASE;
    this.portCount = opts.portCount ?? DEFAULT_PORT_COUNT;
    this.data = this.load();
  }

  private load(): StoreFile {
    if (!existsSync(this.file)) return { version: 1, enrollments: [], devices: [] };
    const parsed = JSON.parse(readFileSync(this.file, "utf8"));
    return {
      version: 1,
      enrollments: Array.isArray(parsed?.enrollments) ? parsed.enrollments : [],
      devices: Array.isArray(parsed?.devices) ? parsed.devices : [],
    };
  }

  private save(): void {
    mkdirSync(this.dir, { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data, null, 2), { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, this.file);
    try {
      chmodSync(this.file, 0o600);
    } catch {
      /* not supported on this filesystem */
    }
  }

  private nowIso(): string {
    return new Date(this.now()).toISOString();
  }

  audit(entry: Omit<AuditEntry, "at">): void {
    try {
      mkdirSync(this.dir, { recursive: true });
      appendFileSync(this.auditFile, JSON.stringify({ at: this.nowIso(), ...entry }) + "\n", { encoding: "utf8", mode: 0o600 });
    } catch (err: any) {
      console.warn(`[remote-link] audit log write failed: ${err?.message || err}`);
    }
  }

  recentAudit(limit = 100): AuditEntry[] {
    if (!existsSync(this.auditFile)) return [];
    const lines = readFileSync(this.auditFile, "utf8").trim().split("\n").filter(Boolean);
    return lines
      .slice(-limit)
      .map((l) => {
        try {
          return JSON.parse(l) as AuditEntry;
        } catch {
          return null;
        }
      })
      .filter((e): e is AuditEntry => e !== null)
      .reverse();
  }

  // -- enrollments -----------------------------------------------------------

  private enrollmentState(e: EnrollmentRecord): PublicEnrollment["state"] {
    if (e.usedAt) return "used";
    if (e.cancelledAt) return "cancelled";
    if (Date.parse(e.expiresAt) <= this.now()) return "expired";
    return "pending";
  }

  publicEnrollment(e: EnrollmentRecord): PublicEnrollment {
    const { codeHash: _omit, ...rest } = e;
    return { ...rest, state: this.enrollmentState(e) };
  }

  listEnrollments(): PublicEnrollment[] {
    return this.data.enrollments.map((e) => this.publicEnrollment(e));
  }

  createEnrollment(input: {
    droneId: string;
    deviceName?: string;
    ttlMinutes?: number;
    createdBy: string;
    /** Policy limits (shortCodes): default and longest validity, in minutes. */
    defaultTtlMinutes?: number;
    maxTtlMinutes?: number;
  }): { enrollment: PublicEnrollment; code: string } {
    const max = Math.min(ENROLLMENT_TTL_MAX_MIN, input.maxTtlMinutes ?? ENROLLMENT_TTL_MAX_MIN);
    const ttl = input.ttlMinutes ?? Math.min(max, input.defaultTtlMinutes ?? ENROLLMENT_TTL_DEFAULT_MIN);
    if (!Number.isInteger(ttl) || ttl < 1 || ttl > max) {
      const why = max < ENROLLMENT_TTL_MAX_MIN ? " (short enrollment codes are required; an admin can turn that protection off in Settings > Network > Remote link)" : "";
      throw new RemoteLinkStoreError(`ttlMinutes must be a whole number from 1 to ${max}${why}`);
    }
    const deviceName = String(input.deviceName ?? "").trim().slice(0, 64) || `drone-${input.droneId}`;
    this.pruneEnrollments();
    const code = randomCode();
    // One clock read: the code lives exactly `ttl` minutes from its creation time.
    const created = this.now();
    const rec: EnrollmentRecord = {
      id: randomBytes(8).toString("hex"),
      droneId: String(input.droneId),
      deviceName,
      codeHash: hashHex(code),
      createdAt: new Date(created).toISOString(),
      createdBy: input.createdBy,
      expiresAt: new Date(created + ttl * 60_000).toISOString(),
      usedAt: null,
      usedByDeviceId: null,
      cancelledAt: null,
    };
    this.data.enrollments.push(rec);
    this.save();
    this.audit({ event: "enrollment.created", actor: input.createdBy, enrollmentId: rec.id, droneId: rec.droneId, detail: `expires ${rec.expiresAt}` });
    return { enrollment: this.publicEnrollment(rec), code };
  }

  cancelEnrollment(id: string, by: string): PublicEnrollment | null {
    const rec = this.data.enrollments.find((e) => e.id === id);
    if (!rec) return null;
    if (this.enrollmentState(rec) === "pending") {
      rec.cancelledAt = this.nowIso();
      this.save();
      this.audit({ event: "enrollment.cancelled", actor: by, enrollmentId: rec.id, droneId: rec.droneId });
    }
    return this.publicEnrollment(rec);
  }

  /** Keep finished enrollments for a day (for the audit view), then drop them. */
  private pruneEnrollments(): void {
    const cutoff = this.now() - 24 * 3600_000;
    this.data.enrollments = this.data.enrollments.filter(
      (e) => this.enrollmentState(e) === "pending" || Date.parse(e.usedAt || e.cancelledAt || e.expiresAt) > cutoff,
    );
  }

  /**
   * Exchange an enrollment code for a device credential. Returns null for any
   * unknown, expired, used or cancelled code (the caller answers all of them
   * the same way). A drone has one active device: an earlier one is revoked.
   */
  redeemEnrollment(rawCode: unknown, ctx: { address: string; deviceName?: string }): {
    device: PublicDevice;
    credential: string;
    replaced: string[];
  } | null {
    const code = normalizeEnrollmentCode(rawCode);
    const probe = sha256(code);
    let match: EnrollmentRecord | null = null;
    // Compare against every record so the time taken does not depend on which matched.
    for (const e of this.data.enrollments) {
      if (hashEquals(e.codeHash, probe) && !match) match = e;
    }
    if (!match || code.length !== CODE_LEN || this.enrollmentState(match) !== "pending") {
      const why = !match ? "unknown code" : `code ${this.enrollmentState(match)}`;
      this.audit({ event: "enrollment.refused", actor: "device", address: ctx.address, enrollmentId: match?.id, droneId: match?.droneId, detail: why });
      return null;
    }

    const replaced: string[] = [];
    let localPort: number | null = null;
    for (const d of this.data.devices) {
      if (d.droneId === match.droneId && !d.revokedAt) {
        d.revokedAt = this.nowIso();
        d.revokedBy = "re-enrollment";
        d.revokeReason = `replaced by enrollment ${match.id}`;
        replaced.push(d.id);
        // Keep the drone's local port, so its connection string stays the same.
        localPort = d.localPort;
        this.audit({ event: "device.revoked", actor: "re-enrollment", deviceId: d.id, droneId: d.droneId, enrollmentId: match.id });
      }
    }
    if (localPort === null) {
      const prev = [...this.data.devices].reverse().find((d) => d.droneId === match!.droneId);
      localPort = prev && !this.portInUse(prev.localPort) ? prev.localPort : this.allocatePort();
    }

    const secret = newSecret();
    const device: DeviceRecord = {
      id: randomBytes(8).toString("hex"),
      droneId: match.droneId,
      name: String(ctx.deviceName ?? "").trim().slice(0, 64) || match.deviceName,
      secretHash: hashHex(secret),
      pendingSecretHash: null,
      localPort,
      createdAt: this.nowIso(),
      enrolledBy: match.createdBy,
      enrolledFrom: ctx.address,
      rotatedAt: null,
      credentialSetAt: this.nowIso(),
      revokedAt: null,
      revokedBy: null,
      revokeReason: null,
      lastConnectedAt: null,
      lastAddress: null,
    };
    match.usedAt = this.nowIso();
    match.usedByDeviceId = device.id;
    this.data.devices.push(device);
    this.save();
    this.audit({ event: "device.enrolled", actor: "device", deviceId: device.id, droneId: device.droneId, enrollmentId: match.id, address: ctx.address, detail: `local port ${localPort}` });
    return { device: this.publicDevice(device), credential: `${CREDENTIAL_PREFIX}_${device.id}_${secret}`, replaced };
  }

  private portInUse(port: number): boolean {
    return this.data.devices.some((d) => !d.revokedAt && d.localPort === port);
  }

  private allocatePort(): number {
    for (let p = this.portBase; p < this.portBase + this.portCount; p++) {
      if (!this.portInUse(p)) return p;
    }
    throw new RemoteLinkStoreError("No free remote-link port: revoke unused devices or raise MOUSE_REMOTE_LINK_PORT_COUNT", 503);
  }

  // -- devices ---------------------------------------------------------------

  publicDevice(d: DeviceRecord): PublicDevice {
    const { secretHash: _a, pendingSecretHash, ...rest } = d;
    return { ...rest, credentialSetAt: d.credentialSetAt ?? null, rotationPending: Boolean(pendingSecretHash), credentialIssuedAt: credentialIssuedAt(d) };
  }

  listDevices(): PublicDevice[] {
    return this.data.devices.map((d) => this.publicDevice(d));
  }

  activeDevices(): PublicDevice[] {
    return this.data.devices.filter((d) => !d.revokedAt).map((d) => this.publicDevice(d));
  }

  getDevice(id: string): PublicDevice | null {
    const d = this.data.devices.find((x) => x.id === id);
    return d ? this.publicDevice(d) : null;
  }

  /**
   * Check a device credential. Returns the device if it is valid and the
   * device is not revoked. Using a rotated (pending) secret makes it the
   * secret and retires the old one.
   */
  authenticate(rawCredential: unknown, address: string, opts: AuthOptions = {}): PublicDevice | null {
    const parsed = parseCredential(rawCredential);
    const probe = sha256(parsed?.secret ?? "");
    const d = parsed ? this.data.devices.find((x) => x.id === parsed.deviceId) : undefined;
    const current = hashEquals(d?.secretHash, probe);
    const pending = hashEquals(d?.pendingSecretHash, probe);
    if (!d || !parsed || (!current && !pending) || d.revokedAt) {
      this.audit({
        event: "device.auth_refused",
        actor: "device",
        deviceId: d?.id,
        droneId: d?.droneId,
        address,
        detail: !parsed ? "malformed credential" : !d ? "unknown device" : d.revokedAt ? "device revoked" : "wrong secret",
      });
      return null;
    }
    // shortCodes policy: a credential past its age limit is refused until an admin
    // re-enrolls the drone. A rotated (pending) credential counts from the rotation.
    const maxAge = opts.maxCredentialAgeMs;
    if (maxAge != null && maxAge > 0) {
      const issued = pending && d.rotatedAt ? d.rotatedAt : credentialIssuedAt(d);
      const age = this.now() - Date.parse(issued);
      if (!(age <= maxAge)) {
        this.audit({
          event: "device.auth_refused",
          actor: "device",
          deviceId: d.id,
          droneId: d.droneId,
          address,
          detail: `credential expired: issued ${issued}, not rotated within ${Math.round(maxAge / DAY_MS)} days; re-enroll the drone`,
        });
        return null;
      }
    }
    if (pending) {
      d.secretHash = d.pendingSecretHash!;
      d.credentialSetAt = this.nowIso();
      d.pendingSecretHash = null;
      this.audit({ event: "device.rotation_completed", actor: "device", deviceId: d.id, droneId: d.droneId, address });
    }
    d.lastConnectedAt = this.nowIso();
    d.lastAddress = address;
    this.save();
    return this.publicDevice(d);
  }

  /**
   * New secret for an authenticated device. The old one stays valid until the
   * new one is first used, so a device that loses the reply can retry.
   */
  /** Milliseconds since the device's current credential was issued (null: unknown device). */
  credentialAgeMs(deviceId: string): number | null {
    const d = this.data.devices.find((x) => x.id === deviceId);
    return d ? this.now() - Date.parse(credentialIssuedAt(d)) : null;
  }

  rotate(deviceId: string, address: string): string {
    const d = this.data.devices.find((x) => x.id === deviceId && !x.revokedAt);
    if (!d) throw new RemoteLinkStoreError("Device not found", 404);
    const secret = newSecret();
    d.pendingSecretHash = hashHex(secret);
    d.rotatedAt = this.nowIso();
    this.save();
    this.audit({ event: "device.rotation_started", actor: "device", deviceId: d.id, droneId: d.droneId, address });
    return `${CREDENTIAL_PREFIX}_${d.id}_${secret}`;
  }

  revoke(deviceId: string, by: string, reason = ""): PublicDevice | null {
    const d = this.data.devices.find((x) => x.id === deviceId);
    if (!d) return null;
    if (!d.revokedAt) {
      d.revokedAt = this.nowIso();
      d.revokedBy = by;
      d.revokeReason = String(reason || "").slice(0, 200) || null;
      d.pendingSecretHash = null;
      this.save();
      this.audit({ event: "device.revoked", actor: by, deviceId: d.id, droneId: d.droneId, detail: d.revokeReason ?? undefined });
    }
    return this.publicDevice(d);
  }
}
