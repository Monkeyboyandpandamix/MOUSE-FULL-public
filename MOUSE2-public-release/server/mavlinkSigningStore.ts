import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from "crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import path from "path";
import { resolveDataDir } from "./dataDir";
import { connectionIdentity, validateConnectionString } from "./mavlinkConnection";

/**
 * Per-vehicle MAVLink2 signing keys (RI-S9b).
 *
 * Keys are 32 random bytes made here, never typed in and never returned by the
 * API. Each key belongs to a vehicle link, named by its connectionIdentity()
 * (the same key the command lease uses), because that is the only thing a
 * bridge process is started with: safeSpawn (server/bridge.ts) looks the link
 * up and hands the key to the bridge in its environment. A drone id is kept as
 * a label. A vehicle reached over more than one signed link (radio and Wi-Fi,
 * say) lists the others as aliases of one entry, since the vehicle holds one key.
 *
 * At rest: DATA_DIR/mavlink_signing_keys.json, mode 0600, written by rename.
 * Each key is sealed with AES-256-GCM, with the link identity as associated
 * data (a sealed key copied to another entry does not open). The store key is
 * derived (HKDF-SHA256) from MOUSE_SIGNING_STORE_SECRET when that is set, which
 * keeps the keys file useless on its own (a backup, a stray commit). Without
 * it, a random store key is kept in DATA_DIR/secrets/mavlink_signing_store.key
 * (0600, directory 0700): the keys are then only as safe as DATA_DIR, the
 * minimum the audit asked for, and the server says so at startup.
 *
 * Rotation keeps both keys: the new key is saved as `pending` before it is sent
 * to the vehicle, and only replaces the active key once the vehicle has been
 * seen using it. Until then bridges keep using the active key. A rotation
 * whose outcome is unknown (link lost mid-way) stays `unconfirmed` with both
 * keys kept until a verify settles which one the vehicle holds.
 *
 * Every change is appended to DATA_DIR/mavlink_signing_audit.jsonl (0600):
 * who, which link, fingerprints, outcome. Never a key.
 *
 * One server per DATA_DIR, as for accounts and remote-link devices.
 */

export const STORE_SECRET_ENV = "MOUSE_SIGNING_STORE_SECRET";
export const GLOBAL_KEY_ENV = "MOUSE_MAVLINK_SIGNING_KEY";
const KEYS_FILE = "mavlink_signing_keys.json";
const AUDIT_FILE = "mavlink_signing_audit.jsonl";
const STORE_KEY_FILE = path.join("secrets", "mavlink_signing_store.key");
const HKDF_INFO = "mouse-mavlink-signing-store-v1";

export class SigningStoreError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

interface Sealed {
  iv: string;
  tag: string;
  ct: string;
}

export type EntryState = "ok" | "rotating" | "unconfirmed";

interface StoredEntry {
  link: string;
  aliases: string[];
  droneId: string | null;
  active: Sealed | null;
  activeFingerprint: string | null;
  activeSetAt: string | null;
  activeSetBy: string | null;
  pending: Sealed | null;
  pendingFingerprint: string | null;
  pendingSince: string | null;
  state: EntryState;
  lastError: string | null;
}

interface StoreFile {
  version: 1;
  /** "env" (MOUSE_SIGNING_STORE_SECRET) or "file" (DATA_DIR/secrets). */
  storeKeySource: "env" | "file";
  /** HKDF salt for the env-derived store key. */
  salt: string;
  /** HMAC of a constant under the store key: tells a wrong store key from a damaged file. */
  check: string;
  entries: StoredEntry[];
}

/** What the API shows: fingerprints and dates, never a key or a sealed key. */
export interface PublicEntry {
  link: string;
  aliases: string[];
  droneId: string | null;
  hasKey: boolean;
  fingerprint: string | null;
  setAt: string | null;
  setBy: string | null;
  state: EntryState;
  pendingFingerprint: string | null;
  pendingSince: string | null;
  lastError: string | null;
}

export interface AuditEntry {
  at: string;
  event: string;
  actor: string;
  link?: string;
  droneId?: string | null;
  fingerprint?: string | null;
  previousFingerprint?: string | null;
  outcome?: string;
  detail?: string;
}

/** Short, one-way identifier of a key for display: 16 hex characters of a domain-separated SHA-256. */
export function keyFingerprint(key: Buffer): string {
  return createHash("sha256").update("mouse-mavlink-signing-fingerprint\0").update(key).digest("hex").slice(0, 16);
}

/**
 * MOUSE_MAVLINK_SIGNING_KEY decoded exactly as scripts/mavlink_common.py does
 * (64 hex characters, or a passphrase hashed with SHA-256), or null when unset.
 */
export function globalSigningKey(env: NodeJS.ProcessEnv = process.env): Buffer | null {
  const raw = String(env[GLOBAL_KEY_ENV] ?? "").trim();
  if (!raw) return null;
  if (/^[0-9a-fA-F]{64}$/.test(raw)) return Buffer.from(raw, "hex");
  if (raw.length < 12) return null; // the bridges refuse it; treat as no usable key
  return createHash("sha256").update(raw, "utf8").digest();
}

/** Canonical link name for a connection string; throws SigningStoreError when it is not a valid link. */
export function linkIdentity(connectionString: unknown): string {
  const raw = typeof connectionString === "string" ? connectionString.trim() : "";
  if (!raw) throw new SigningStoreError("connectionString is required");
  try {
    validateConnectionString(raw);
  } catch (e: any) {
    throw new SigningStoreError(`Invalid connection: ${e?.message || e}`);
  }
  return connectionIdentity(raw);
}

function storeSecretFromEnv(env: NodeJS.ProcessEnv): string | null {
  const s = String(env[STORE_SECRET_ENV] ?? "").trim();
  if (!s) return null;
  if (s.length < 16 || /^change-this/i.test(s)) {
    throw new SigningStoreError(`${STORE_SECRET_ENV} is too short (16+ characters) or a placeholder`, 500);
  }
  return s;
}

export interface SigningStoreOptions {
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}

export class MavlinkSigningStore {
  readonly file: string;
  readonly auditFile: string;
  private readonly storeKeyFile: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly now: () => number;

  constructor(readonly dir: string, opts: SigningStoreOptions = {}) {
    this.file = path.join(dir, KEYS_FILE);
    this.auditFile = path.join(dir, AUDIT_FILE);
    this.storeKeyFile = path.join(dir, STORE_KEY_FILE);
    this.env = opts.env ?? process.env;
    this.now = opts.now ?? Date.now;
  }

  private nowIso(): string {
    return new Date(this.now()).toISOString();
  }

  /** Where the store key comes from right now. */
  storeKeySource(): "env" | "file" {
    return storeSecretFromEnv(this.env) ? "env" : "file";
  }

  // --- file and store key ---------------------------------------------------

  private read(): StoreFile | null {
    if (!existsSync(this.file)) return null;
    let parsed: any;
    try {
      parsed = JSON.parse(readFileSync(this.file, "utf8"));
    } catch {
      throw new SigningStoreError("The signing key store is damaged (not valid JSON)", 500);
    }
    if (parsed?.version !== 1 || !Array.isArray(parsed?.entries) || typeof parsed?.check !== "string") {
      throw new SigningStoreError("The signing key store is damaged (unknown format)", 500);
    }
    return parsed as StoreFile;
  }

  private write(data: StoreFile): void {
    mkdirSync(this.dir, { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, this.file);
    try {
      chmodSync(this.file, 0o600);
    } catch {
      /* not supported on this filesystem */
    }
  }

  private fileStoreKey(create: boolean): Buffer | null {
    if (existsSync(this.storeKeyFile)) {
      const hex = readFileSync(this.storeKeyFile, "utf8").trim();
      if (!/^[0-9a-f]{64}$/.test(hex)) throw new SigningStoreError("The signing store key file is damaged", 500);
      return Buffer.from(hex, "hex");
    }
    if (!create) return null;
    const dir = path.dirname(this.storeKeyFile);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(dir, 0o700);
    } catch {
      /* not supported */
    }
    const key = randomBytes(32);
    writeFileSync(this.storeKeyFile, key.toString("hex") + "\n", { encoding: "utf8", mode: 0o600, flag: "wx" });
    return key;
  }

  private storeKey(data: Pick<StoreFile, "storeKeySource" | "salt">, create: boolean): Buffer {
    const secret = storeSecretFromEnv(this.env);
    if (data.storeKeySource === "env") {
      if (!secret) throw new SigningStoreError(`The signing keys were sealed with ${STORE_SECRET_ENV}, which is not set`, 500);
      return Buffer.from(hkdfSync("sha256", Buffer.from(secret, "utf8"), Buffer.from(data.salt, "base64"), HKDF_INFO, 32));
    }
    if (secret) {
      throw new SigningStoreError(
        `The signing keys were sealed with the store key file, but ${STORE_SECRET_ENV} is now set; unset it, or remove every key and provision again`,
        500,
      );
    }
    const k = this.fileStoreKey(create);
    if (!k) throw new SigningStoreError("The signing store key file is missing; the stored keys cannot be opened", 500);
    return k;
  }

  private static check(storeKey: Buffer): string {
    return createHmac("sha256", storeKey).update("mouse-mavlink-signing-store-check").digest("base64");
  }

  /** The store file and its key, created empty on first use when `create`. */
  private open(create: boolean): { data: StoreFile; key: Buffer } | null {
    let data = this.read();
    if (!data) {
      if (!create) return null;
      const source = this.storeKeySource();
      const fresh = { version: 1 as const, storeKeySource: source, salt: randomBytes(16).toString("base64"), check: "", entries: [] };
      const key = this.storeKey(fresh, true);
      fresh.check = MavlinkSigningStore.check(key);
      this.write(fresh);
      return { data: fresh, key };
    }
    const key = this.storeKey(data, false);
    const want = Buffer.from(MavlinkSigningStore.check(key), "base64");
    const got = Buffer.from(data.check, "base64");
    if (want.length !== got.length || !timingSafeEqual(want, got)) {
      throw new SigningStoreError("The signing store key does not match the stored keys (wrong secret or store key file)", 500);
    }
    return { data, key };
  }

  private static seal(storeKey: Buffer, link: string, key: Buffer): Sealed {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", storeKey, iv);
    c.setAAD(Buffer.from(`mavlink-signing:${link}`, "utf8"));
    const ct = Buffer.concat([c.update(key), c.final()]);
    return { iv: iv.toString("base64"), tag: c.getAuthTag().toString("base64"), ct: ct.toString("base64") };
  }

  private static unseal(storeKey: Buffer, link: string, s: Sealed): Buffer {
    try {
      const d = createDecipheriv("aes-256-gcm", storeKey, Buffer.from(s.iv, "base64"));
      d.setAAD(Buffer.from(`mavlink-signing:${link}`, "utf8"));
      d.setAuthTag(Buffer.from(s.tag, "base64"));
      const key = Buffer.concat([d.update(Buffer.from(s.ct, "base64")), d.final()]);
      if (key.length !== 32) throw new Error("bad length");
      return key;
    } catch {
      throw new SigningStoreError(`The stored signing key for ${link} cannot be opened (damaged or moved)`, 500);
    }
  }

  private static find(data: StoreFile, id: string): StoredEntry | undefined {
    return data.entries.find((e) => e.link === id || e.aliases.includes(id));
  }

  private static toPublic(e: StoredEntry): PublicEntry {
    return {
      link: e.link,
      aliases: [...e.aliases],
      droneId: e.droneId,
      hasKey: e.active !== null,
      fingerprint: e.activeFingerprint,
      setAt: e.activeSetAt,
      setBy: e.activeSetBy,
      state: e.state,
      pendingFingerprint: e.pendingFingerprint,
      pendingSince: e.pendingSince,
      lastError: e.lastError,
    };
  }

  // --- reads ------------------------------------------------------------------

  list(): PublicEntry[] {
    const opened = this.open(false);
    return opened ? opened.data.entries.map(MavlinkSigningStore.toPublic) : [];
  }

  entryFor(connectionString: string): PublicEntry | null {
    const id = connectionIdentity(connectionString);
    const data = this.read();
    const e = data ? MavlinkSigningStore.find(data, id) : undefined;
    return e ? MavlinkSigningStore.toPublic(e) : null;
  }

  /**
   * The key bridges on this link must sign with: the entry's active key, or
   * null when the link has no entry (the bridge then falls back to
   * MOUSE_MAVLINK_SIGNING_KEY, if set, or runs unsigned). Throws when the link
   * has an entry whose key cannot be opened: the caller must not start the
   * bridge unsigned in that case.
   */
  activeKeyFor(connectionString: string): Buffer | null {
    const id = connectionIdentity(connectionString);
    if (!id || !existsSync(this.file)) return null;
    let data: StoreFile | null;
    try {
      data = this.read();
    } catch (err) {
      // A store that cannot be parsed says nothing about which links have keys.
      // Refusing every bridge would also stop LAND/RTL to every drone, signed or
      // not. Bridges then use the global key (or none); a vehicle that enforces
      // signing still ignores anything not signed with its own key, so this
      // gives an attacker nothing. Key management (provision/rotate/remove)
      // still refuses until the file is repaired. A link whose entry exists but
      // cannot be opened is still refused below (only that drone).
      const now = Date.now();
      if (now - lastDamagedWarning > 60_000) {
        lastDamagedWarning = now;
        console.error(`[signing] CRITICAL: ${(err as Error)?.message || err}; bridges fall back to the global key until it is repaired`);
      }
      return null;
    }
    if (!data) return null;
    const e = MavlinkSigningStore.find(data, id);
    if (!e || !e.active) return null;
    const opened = this.open(false);
    if (!opened) return null;
    return MavlinkSigningStore.unseal(opened.key, e.link, e.active);
  }

  // --- rotation -------------------------------------------------------------

  /**
   * Make a new key for `link` and save it as pending (before it goes anywhere
   * near the vehicle, so a crash mid-rotation loses nothing). Returns the key
   * the vehicle holds now as far as the server knows (the entry's active key,
   * else the global key, else none) and the new one. The caller sends them to
   * mavlink_signing.py and reports back with finishRotation().
   */
  beginRotation(
    connectionString: string,
    opts: { droneId?: string | null; aliases?: string[]; actor: string; mode: "provision" | "rotate" },
  ): { link: string; current: Buffer | null; currentSource: "entry" | "global" | "none"; next: Buffer; fingerprint: string } {
    const link = linkIdentity(connectionString);
    const aliases = (opts.aliases ?? []).map((a) => linkIdentity(a)).filter((a) => a !== link);
    const { data, key } = this.open(true)!;
    for (const a of aliases) {
      const other = MavlinkSigningStore.find(data, a);
      if (other && other.link !== link) throw new SigningStoreError(`${a} already belongs to the key for ${other.link}`, 409);
    }
    let e = MavlinkSigningStore.find(data, link);
    if (e && e.link !== link) throw new SigningStoreError(`${link} is an alias of ${e.link}; use that link`, 409);
    if (e?.state === "rotating") throw new SigningStoreError("A key change for this link is already in progress", 409);
    if (e?.state === "unconfirmed") {
      throw new SigningStoreError("The last key change on this link was not confirmed; verify it before changing the key again", 409);
    }
    if (opts.mode === "provision" && e?.active) throw new SigningStoreError("This link already has a key; rotate it instead", 409);
    if (opts.mode === "rotate" && !e?.active) throw new SigningStoreError("This link has no key yet; provision one first", 409);

    let current: Buffer | null = null;
    let currentSource: "entry" | "global" | "none" = "none";
    if (e?.active) {
      current = MavlinkSigningStore.unseal(key, e.link, e.active);
      currentSource = "entry";
    } else {
      current = globalSigningKey(this.env);
      if (current) currentSource = "global";
    }

    const next = randomBytes(32);
    const fingerprint = keyFingerprint(next);
    if (!e) {
      e = {
        link,
        aliases: [],
        droneId: null,
        active: null,
        activeFingerprint: null,
        activeSetAt: null,
        activeSetBy: null,
        pending: null,
        pendingFingerprint: null,
        pendingSince: null,
        state: "ok",
        lastError: null,
      };
      data.entries.push(e);
    }
    if (opts.droneId !== undefined) e.droneId = opts.droneId ? String(opts.droneId).slice(0, 128) : null;
    if (opts.aliases !== undefined) e.aliases = Array.from(new Set(aliases));
    e.pending = MavlinkSigningStore.seal(key, link, next);
    e.pendingFingerprint = fingerprint;
    e.pendingSince = this.nowIso();
    e.state = "rotating";
    e.lastError = null;
    this.write(data);
    return { link, current, currentSource, next, fingerprint };
  }

  /**
   * Settle a rotation from what the vehicle was seen holding:
   *  - "new": the pending key becomes the active key (the old one is dropped);
   *  - "old": the vehicle kept its key; the pending key is dropped;
   *  - "unknown": both keys are kept and the entry is marked unconfirmed.
   */
  finishRotation(link: string, holds: "new" | "old" | "unknown", actor: string, error?: string | null): PublicEntry {
    const opened = this.open(false);
    if (!opened) throw new SigningStoreError("No signing keys stored", 404);
    const { data } = opened;
    const e = MavlinkSigningStore.find(data, link);
    if (!e || !e.pending) throw new SigningStoreError("No key change in progress for this link", 404);
    if (holds === "new") {
      e.active = e.pending;
      e.activeFingerprint = e.pendingFingerprint;
      e.activeSetAt = this.nowIso();
      e.activeSetBy = actor;
      e.pending = null;
      e.pendingFingerprint = null;
      e.pendingSince = null;
      e.state = "ok";
      e.lastError = error ?? null;
    } else if (holds === "old") {
      e.pending = null;
      e.pendingFingerprint = null;
      e.pendingSince = null;
      e.state = "ok";
      e.lastError = error ?? null;
    } else {
      e.state = "unconfirmed";
      e.lastError = error ?? "The vehicle was not seen using either key";
    }
    // A first provisioning that did not take leaves nothing behind.
    if (!e.active && !e.pending) data.entries = data.entries.filter((x) => x !== e);
    this.write(data);
    return MavlinkSigningStore.toPublic(e);
  }

  /** Keys to try when settling an unconfirmed rotation. */
  candidateKeys(connectionString: string): { link: string; active: Buffer | null; pending: Buffer | null; global: Buffer | null } {
    const link = linkIdentity(connectionString);
    const opened = this.open(false);
    const e = opened ? MavlinkSigningStore.find(opened.data, link) : undefined;
    if (!opened || !e) throw new SigningStoreError("This link has no signing key", 404);
    return {
      link: e.link,
      active: e.active ? MavlinkSigningStore.unseal(opened.key, e.link, e.active) : null,
      pending: e.pending ? MavlinkSigningStore.unseal(opened.key, e.link, e.pending) : null,
      global: globalSigningKey(this.env),
    };
  }

  /** Mark a rotation as in progress again (verify, retry) or back to unconfirmed. */
  setState(link: string, state: EntryState): void {
    const opened = this.open(false);
    const e = opened ? MavlinkSigningStore.find(opened.data, link) : undefined;
    if (!opened || !e) return;
    e.state = state;
    this.write(opened.data);
  }

  /** Delete the entry (the vehicle was told to stop signing, or the operator chose to forget it). */
  remove(connectionString: string): PublicEntry {
    const link = linkIdentity(connectionString);
    const opened = this.open(false);
    const e = opened ? MavlinkSigningStore.find(opened.data, link) : undefined;
    if (!opened || !e) throw new SigningStoreError("This link has no signing key", 404);
    opened.data.entries = opened.data.entries.filter((x) => x !== e);
    this.write(opened.data);
    return MavlinkSigningStore.toPublic(e);
  }

  // --- audit ------------------------------------------------------------------

  audit(entry: Omit<AuditEntry, "at">): void {
    try {
      mkdirSync(this.dir, { recursive: true });
      appendFileSync(this.auditFile, JSON.stringify({ at: this.nowIso(), ...entry }) + "\n", { encoding: "utf8", mode: 0o600 });
    } catch (err: any) {
      console.warn(`[signing] audit log write failed: ${err?.message || err}`);
    }
  }

  recentAudit(limit = 100): AuditEntry[] {
    if (!existsSync(this.auditFile)) return [];
    const lines = readFileSync(this.auditFile, "utf8").trim().split("\n").filter(Boolean);
    const out: AuditEntry[] = [];
    for (const l of lines.slice(-Math.max(1, Math.min(1000, limit)))) {
      try {
        out.push(JSON.parse(l));
      } catch {
        /* skip a damaged line */
      }
    }
    return out.reverse();
  }
}

let store: MavlinkSigningStore | null = null;
let lastDamagedWarning = 0;

/** The server's store, under the current DATA_DIR. */
export function mavlinkSigningStore(): MavlinkSigningStore {
  const dir = resolveDataDir();
  if (!store || store.dir !== dir) store = new MavlinkSigningStore(dir);
  return store;
}
