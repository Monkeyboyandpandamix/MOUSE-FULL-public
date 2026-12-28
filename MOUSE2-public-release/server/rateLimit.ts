import { createHash } from "crypto";
import { getFirebaseAdminDb } from "./firebaseAdmin";
import { isSafetyAction } from "./commandLease";

/**
 * Simple in-memory rate limiter for sensitive command endpoints.
 * Limits requests per identifier (user/session) within a sliding window.
 */

const WINDOW_MS = 60_000; // 1 minute
const MAX_REQUESTS = 30; // per minute per user

const store = new Map<string, number[]>();

function prune(old: number[], now: number): number[] {
  return old.filter((t) => now - t < WINDOW_MS);
}

/**
 * Forget identifiers with no request inside the window. Runs at most once per
 * window, so each map holds only the users and addresses seen recently
 * instead of every one since the server started.
 */
function makeIdleSweeper(map: Map<string, number[]>, windowMs: number) {
  let lastSweep = 0;
  return (now: number) => {
    if (now - lastSweep < windowMs) return;
    lastSweep = now;
    for (const [key, timestamps] of Array.from(map.entries())) {
      if (timestamps.every((t) => now - t >= windowMs)) map.delete(key);
    }
  };
}
const sweepIdleCommandUsers = makeIdleSweeper(store, WINDOW_MS);

export function rateLimit(
  identifier: string,
): { allowed: boolean; remaining: number } {
  const now = Date.now();
  sweepIdleCommandUsers(now);
  let timestamps = store.get(identifier) ?? [];
  timestamps = prune(timestamps, now);

  if (timestamps.length >= MAX_REQUESTS) {
    return { allowed: false, remaining: 0 };
  }

  timestamps.push(now);
  store.set(identifier, timestamps);
  return { allowed: true, remaining: MAX_REQUESTS - timestamps.length };
}

/** Test seam: empties the per-user command counters; the limit itself is unchanged. */
export function __resetCommandRateLimitForTests(): void {
  store.clear();
}

export function rateLimitMiddleware(req: any, res: any, next: any) {
  // A command that only makes the vehicle safer (RTL, LAND, hold, abort, stop)
  // is never refused for volume: after a burst of gamepad or terminal commands
  // the budget could be spent exactly when the operator needs it. Not counted either.
  const apiPath = String(req.baseUrl || "") + String(req.path || "");
  const path = apiPath || String(req.originalUrl || "").split("?")[0];
  const type = String(req.body?.commandType || req.body?.type || "").trim().toLowerCase();
  // Disarm is the gamepad's emergency stop; the permission and lease checks still apply.
  if (isSafetyAction(path, req.body) || (path === "/api/commands/dispatch" && type === "disarm")) return next();
  const session = (req as any).serverSession;
  const identifier = session?.userId ?? req.ip ?? "anonymous";
  const { allowed, remaining } = rateLimit(identifier);
  res.setHeader("X-RateLimit-Remaining", String(remaining));
  if (!allowed) {
    return res.status(429).json({
      success: false,
      error: "Too many requests. Please wait before sending more commands.",
    });
  }
  next();
}

const LOGIN_WINDOW_MS = 60_000;
const LOGIN_MAX_ATTEMPTS = 5;
const loginStore = new Map<string, number[]>();
const sweepIdleLoginAddresses = makeIdleSweeper(loginStore, LOGIN_WINDOW_MS);

export function rateLimitLogin(ip: string): { allowed: boolean; remaining: number } {
  const now = Date.now();
  sweepIdleLoginAddresses(now);
  let timestamps = loginStore.get(ip) ?? [];
  timestamps = timestamps.filter((t) => now - t < LOGIN_WINDOW_MS);

  if (timestamps.length >= LOGIN_MAX_ATTEMPTS) {
    return { allowed: false, remaining: 0 };
  }

  timestamps.push(now);
  loginStore.set(ip, timestamps);
  return { allowed: true, remaining: LOGIN_MAX_ATTEMPTS - timestamps.length };
}

export function rateLimitLoginMiddleware(req: any, res: any, next: any) {
  const ip = req.ip ?? req.socket?.remoteAddress ?? "unknown";
  const { allowed, remaining } = rateLimitLogin(ip);
  res.setHeader("X-RateLimit-Remaining", String(remaining));
  if (!allowed) {
    return res.status(429).json({
      success: false,
      error: "Too many login attempts. Please try again in a minute.",
    });
  }
  next();
}

/**
 * RI-R3: per-username lockout, independent of the client IP, so rotating IPs
 * (or a proxy that hides them) does not give an attacker unlimited guesses at
 * one account. After ACCOUNT_MAX_FAILURES failed logins within
 * ACCOUNT_FAILURE_WINDOW_MS the account is locked for ACCOUNT_LOCK_MS.
 * A successful login clears the counter. The key is the lowercased username,
 * whether or not the account exists, so the response does not reveal which
 * usernames are real.
 */
export const ACCOUNT_MAX_FAILURES = 10;
export const ACCOUNT_FAILURE_WINDOW_MS = 15 * 60_000;
export const ACCOUNT_LOCK_MS = 15 * 60_000;
const MAX_TRACKED_ACCOUNTS = 10_000;

const accountFailures = new Map<string, { failures: number[]; lockedUntil: number }>();

function accountKey(username: string): string {
  return String(username || "").trim().toLowerCase();
}

/** Milliseconds until the account unlocks, or 0 if logins are allowed. */
export function accountLockRemainingMs(username: string, now = Date.now()): number {
  const entry = accountFailures.get(accountKey(username));
  if (!entry) return 0;
  return entry.lockedUntil > now ? entry.lockedUntil - now : 0;
}

export function recordLoginFailure(username: string, now = Date.now()): void {
  const key = accountKey(username);
  if (!key) return;
  if (!accountFailures.has(key) && accountFailures.size >= MAX_TRACKED_ACCOUNTS) {
    // Bound memory: drop entries that are neither locked nor recently failing.
    for (const [k, v] of Array.from(accountFailures.entries())) {
      if (v.lockedUntil <= now && v.failures.every((t) => now - t >= ACCOUNT_FAILURE_WINDOW_MS)) accountFailures.delete(k);
    }
    if (accountFailures.size >= MAX_TRACKED_ACCOUNTS) return;
  }
  const entry = accountFailures.get(key) ?? { failures: [], lockedUntil: 0 };
  entry.failures = entry.failures.filter((t) => now - t < ACCOUNT_FAILURE_WINDOW_MS);
  entry.failures.push(now);
  if (entry.failures.length >= ACCOUNT_MAX_FAILURES) {
    entry.lockedUntil = now + ACCOUNT_LOCK_MS;
    entry.failures = [];
  }
  accountFailures.set(key, entry);
}

export function recordLoginSuccess(username: string): void {
  accountFailures.delete(accountKey(username));
}

export function __resetLoginLimitsForTests(): void {
  accountFailures.clear();
  loginStore.clear();
}

/** RI-R3b: let an admin end a lockout (also done on password reset). */
export function clearAccountLock(username: string): boolean {
  return accountFailures.delete(accountKey(username));
}

/**
 * RI-R3b: the same lockout shared across server instances through Firestore
 * (when configured, as sessions are; RI-R2). Without this, an attacker spread
 * over N instances behind a load balancer gets N x ACCOUNT_MAX_FAILURES
 * guesses per window and an admin's unlock only reaches one instance.
 *
 * Documents are keyed by a hash of the username, so attempted (possibly
 * non-existent) usernames are not stored in clear. Each failure is counted in
 * a transaction. If Firestore is unreachable or slower than
 * SHARED_LOCKOUT_TIMEOUT_MS, the in-memory per-instance lockout still applies.
 */

const LOCKOUT_COLLECTION = "gcs_login_lockouts";
export const SHARED_LOCKOUT_TIMEOUT_MS = 2000;

type LockoutDb = { collection(name: string): any; runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> };
let lockoutDbOverride: LockoutDb | null | undefined;
/** Test seam: replace the Firestore handle (null = none). Pass undefined to restore. */
export function __setLockoutDbForTests(db: LockoutDb | null | undefined): void {
  lockoutDbOverride = db;
}
function lockoutDb(): LockoutDb | null {
  if (lockoutDbOverride !== undefined) return lockoutDbOverride;
  try {
    return (getFirebaseAdminDb() as any) || null;
  } catch {
    return null;
  }
}

export function lockoutDocId(username: string): string {
  return createHash("sha256").update(`mouse-lockout:${accountKey(username)}`).digest("hex");
}

let lastSharedWarnAt = 0;
async function withSharedStore<T>(what: string, fn: (db: LockoutDb) => Promise<T>): Promise<T | undefined> {
  const db = lockoutDb();
  if (!db) return undefined;
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      fn(db),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("timed out")), SHARED_LOCKOUT_TIMEOUT_MS);
      }),
    ]);
  } catch (err: any) {
    const now = Date.now();
    if (now - lastSharedWarnAt > 60_000) {
      lastSharedWarnAt = now;
      console.warn(`[auth] shared login lockout ${what} failed (${err?.message || err}); using this instance's lockout only`);
    }
    return undefined;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function mirrorLocalLock(username: string, lockedUntil: number): void {
  const key = accountKey(username);
  if (!key) return;
  const entry = accountFailures.get(key) ?? { failures: [], lockedUntil: 0 };
  if (lockedUntil > entry.lockedUntil) {
    entry.lockedUntil = lockedUntil;
    entry.failures = [];
    accountFailures.set(key, entry);
  }
}

/** Lockout check across instances: the later of this instance's and the shared lock. */
export async function sharedAccountLockRemainingMs(username: string, now = Date.now()): Promise<number> {
  const local = accountLockRemainingMs(username, now);
  if (!accountKey(username)) return local;
  const remoteUntil = await withSharedStore("read", async (db) => {
    const snap = await db.collection(LOCKOUT_COLLECTION).doc(lockoutDocId(username)).get();
    return snap?.exists ? Number(snap.data()?.lockedUntil) || 0 : 0;
  });
  if (remoteUntil && remoteUntil > now) {
    mirrorLocalLock(username, remoteUntil);
    return Math.max(local, remoteUntil - now);
  }
  return local;
}

/** Count a failure here and in the shared store (in a transaction). */
export async function recordSharedLoginFailure(username: string, now = Date.now()): Promise<void> {
  recordLoginFailure(username, now);
  if (!accountKey(username)) return;
  const lockedUntil = await withSharedStore("update", (db) => {
    const ref = db.collection(LOCKOUT_COLLECTION).doc(lockoutDocId(username));
    return db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const data = snap?.exists ? snap.data() || {} : {};
      let failures: number[] = (Array.isArray(data.failures) ? data.failures : [])
        .map(Number)
        .filter((t: number) => Number.isFinite(t) && now - t < ACCOUNT_FAILURE_WINDOW_MS);
      let until = Number(data.lockedUntil) || 0;
      failures.push(now);
      if (failures.length >= ACCOUNT_MAX_FAILURES) {
        until = now + ACCOUNT_LOCK_MS;
        failures = [];
      }
      tx.set(ref, {
        failures: failures.slice(-ACCOUNT_MAX_FAILURES),
        lockedUntil: until,
        updatedAt: now,
        // For an optional Firestore TTL policy on this field.
        expiresAt: new Date(Math.max(until, now + ACCOUNT_FAILURE_WINDOW_MS)),
      });
      return until;
    });
  });
  if (lockedUntil && lockedUntil > now) mirrorLocalLock(username, lockedUntil);
}

/** Successful login or admin unlock / password reset: clear here and in the shared store. */
export async function clearSharedAccountLock(username: string): Promise<boolean> {
  const local = accountFailures.delete(accountKey(username));
  if (!accountKey(username)) return local;
  const remote = await withSharedStore("clear", async (db) => {
    const ref = db.collection(LOCKOUT_COLLECTION).doc(lockoutDocId(username));
    const snap = await ref.get();
    const wasLocked = !!snap?.exists && (Number(snap.data()?.lockedUntil) || 0) > Date.now();
    if (snap?.exists) await ref.delete();
    return wasLocked;
  });
  return local || !!remote;
}
