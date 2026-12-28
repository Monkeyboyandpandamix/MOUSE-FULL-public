/**
 * Cross-process coordination for the JSON file store under DATA_DIR.
 *
 * FileStorage serializes its read-modify-write methods inside one process
 * (runFileMutation). Two server processes on one DATA_DIR each had their own
 * queue, so one could read a file, the other write it, and the first write
 * its stale copy back: a lost update. Each mutation now also holds an
 * advisory lock file, DATA_DIR/.locks/storage.lock, created with O_EXCL.
 *
 * - One lock for the whole store, not one per collection: the in-process
 *   queue is already global, so a finer lock would not let one process do
 *   more at once, and nested mutations (deleteMission -> waypoints) could
 *   take per-collection locks in different orders and deadlock two processes.
 * - The lock records owner pid, host and a random token. A lock is stale when
 *   its owner is on this host and no longer running (crash while holding it),
 *   or when it has not been refreshed for STALE_MS (owner hung, pid reused,
 *   or another host). The holder refreshes its mtime while it holds it.
 * - Removing a stale lock is done under a short-lived break lock, and only if
 *   the lock still holds the token that was judged stale, so two processes
 *   that both see the same stale lock cannot remove each other's new one.
 * - Acquiring never falls back to writing without the lock: after
 *   ACQUIRE_TIMEOUT_MS it throws and the change is refused.
 *
 * Every server process also registers itself in DATA_DIR/.locks/processes
 * (registerDataDirProcess), so a second process on the same DATA_DIR is
 * reported at startup: other state under DATA_DIR (accounts, sessions,
 * runtime state, queues) is still read and written per process.
 */
import { randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, statSync, unlinkSync, utimesSync, writeSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export const STALE_MS = Number(process.env.MOUSE_STORAGE_LOCK_STALE_MS) || 30_000;
export const ACQUIRE_TIMEOUT_MS = Number(process.env.MOUSE_STORAGE_LOCK_TIMEOUT_MS) || 60_000;
const BREAK_STALE_MS = 5_000;

interface LockOwner {
  pid: number;
  host: string;
  token: string;
  acquiredAt: string;
}

function locksDir(dataDir: string) {
  return path.join(dataDir, ".locks");
}

export function storageLockPath(dataDir: string) {
  return path.join(locksDir(dataDir), "storage.lock");
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to another user.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Create `file` with O_EXCL and write `owner` into it. False if it exists. */
function tryCreate(file: string, owner: LockOwner): boolean {
  let fd: number;
  try {
    fd = openSync(file, "wx");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
  try {
    writeSync(fd, JSON.stringify(owner));
  } finally {
    closeSync(fd);
  }
  return true;
}

/** The lock's owner and age, or null if there is no lock file. */
function inspect(file: string): { owner: LockOwner | null; ageMs: number } | null {
  let mtimeMs: number;
  let raw: string;
  try {
    mtimeMs = statSync(file).mtimeMs;
    raw = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  let owner: LockOwner | null = null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.token === "string") owner = parsed;
  } catch {
    // Empty or partial: the owner died between create and write, or is
    // writing right now. Only age decides.
  }
  return { owner, ageMs: Date.now() - mtimeMs };
}

function isStale(info: { owner: LockOwner | null; ageMs: number }, staleMs: number): boolean {
  if (info.ageMs > staleMs) return true;
  const o = info.owner;
  // Give a just-created lock time to receive its content.
  if (!o) return false;
  return o.host === os.hostname() && o.pid !== process.pid && !isPidAlive(o.pid);
}

function newOwner(): LockOwner {
  return { pid: process.pid, host: os.hostname(), token: randomBytes(12).toString("hex"), acquiredAt: new Date().toISOString() };
}

/**
 * Remove `file` if it still holds the stale lock `seen` (same token, or both
 * unreadable). Guarded by a break lock so the check and the unlink are one step
 * for every process that follows this protocol.
 */
function breakStale(file: string, seen: LockOwner | null, staleMs: number): void {
  const breakFile = `${file}.break`;
  const me = newOwner();
  if (!tryCreate(breakFile, me)) {
    // Another process is breaking the lock. Its break lock is held for a
    // read and an unlink; if it is old, its owner died in between.
    const b = inspect(breakFile);
    if (b && isStale(b, BREAK_STALE_MS)) {
      try { unlinkSync(breakFile); } catch { /* already gone */ }
    }
    return;
  }
  try {
    const now = inspect(file);
    if (!now) return;
    const same = (now.owner?.token ?? null) === (seen?.token ?? null);
    if (same && isStale(now, staleMs)) {
      unlinkSync(file);
      const who = now.owner ? `pid ${now.owner.pid} on ${now.owner.host}` : "an unknown owner";
      console.warn(`[storage] removed a stale storage lock held by ${who} (${Math.round(now.ageMs / 1000)} s old)`);
    }
  } finally {
    try { unlinkSync(breakFile); } catch { /* ignore */ }
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface HeldLock {
  release(): void;
}

/** Acquire the DATA_DIR storage lock, waiting (with backoff) while another live process holds it. */
export async function acquireStorageLock(
  dataDir: string,
  opts: { staleMs?: number; timeoutMs?: number } = {},
): Promise<HeldLock> {
  const staleMs = opts.staleMs ?? STALE_MS;
  const timeoutMs = opts.timeoutMs ?? ACQUIRE_TIMEOUT_MS;
  const file = storageLockPath(dataDir);
  mkdirSync(locksDir(dataDir), { recursive: true });
  const owner = newOwner();
  const deadline = Date.now() + timeoutMs;
  let delay = 1;
  for (;;) {
    if (tryCreate(file, owner)) break;
    const info = inspect(file);
    if (info && isStale(info, staleMs)) {
      breakStale(file, info.owner, staleMs);
      // Falls through to a short wait: another process may be breaking it.
      delay = 1;
    }
    if (Date.now() > deadline) {
      const who = info?.owner ? `pid ${info.owner.pid} on ${info.owner.host}` : "another process";
      throw new Error(`Timed out after ${timeoutMs} ms waiting for the storage lock held by ${who} (${file})`);
    }
    await sleep(delay + Math.random() * delay);
    delay = Math.min(delay * 2, 50);
  }

  // Keep the lock fresh while a long mutation holds it.
  const heartbeat = setInterval(() => {
    try {
      const now = new Date();
      utimesSync(file, now, now);
    } catch { /* checked on release */ }
  }, Math.max(1000, Math.floor(staleMs / 3)));
  heartbeat.unref();

  let released = false;
  return {
    release() {
      if (released) return;
      released = true;
      clearInterval(heartbeat);
      // Only remove the lock if it is still ours (it is, unless this process
      // stalled past STALE_MS and another process broke it).
      const info = inspect(file);
      if (info?.owner?.token === owner.token) {
        unlinkSync(file);
      } else {
        console.error(`[storage] the storage lock was taken from this process (pid ${process.pid}) while it held it; a write may have raced with another process`);
      }
    },
  };
}

export async function withStorageLock<T>(dataDir: string, fn: () => Promise<T>): Promise<T> {
  const lock = await acquireStorageLock(dataDir);
  try {
    return await fn();
  } finally {
    lock.release();
  }
}

// ---------------------------------------------------------------------------
// Process registry: tell the operator when two servers share one DATA_DIR.

interface ProcessEntry {
  pid: number;
  host: string;
  startedAt: string;
  backend: "file" | "db";
}

const REGISTRY_STALE_MS = 90_000;

function registryDir(dataDir: string) {
  return path.join(locksDir(dataDir), "processes");
}

/** Other server processes registered on this DATA_DIR that are still running. */
export function findOtherLiveProcesses(dataDir: string): ProcessEntry[] {
  const dir = registryDir(dataDir);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const host = os.hostname();
  const live: ProcessEntry[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const file = path.join(dir, name);
    try {
      const entry = JSON.parse(readFileSync(file, "utf8")) as ProcessEntry;
      if (entry.host === host && entry.pid === process.pid) continue;
      const alive = entry.host === host
        ? isPidAlive(entry.pid)
        : Date.now() - statSync(file).mtimeMs < REGISTRY_STALE_MS;
      if (alive) live.push(entry);
      else unlinkSync(file);
    } catch {
      // Unreadable or removed meanwhile: ignore.
    }
  }
  return live;
}

/**
 * Register this server process on DATA_DIR and warn if another one is already
 * running there. Returns the warning (also logged), or null.
 */
export function registerDataDirProcess(
  dataDir: string,
  backend: "file" | "db",
  warn: (msg: string) => void = (m) => console.warn(m),
): string | null {
  const dir = registryDir(dataDir);
  mkdirSync(dir, { recursive: true });
  const others = findOtherLiveProcesses(dataDir);
  const file = path.join(dir, `${os.hostname().replace(/[^\w.-]/g, "_")}-${process.pid}.json`);
  const entry: ProcessEntry = { pid: process.pid, host: os.hostname(), startedAt: new Date().toISOString(), backend };
  try { unlinkSync(file); } catch { /* none */ }
  tryCreate(file, entry as unknown as LockOwner);
  const refresh = setInterval(() => {
    try { const now = new Date(); utimesSync(file, now, now); } catch { /* ignore */ }
  }, REGISTRY_STALE_MS / 3);
  refresh.unref();
  process.once("exit", () => {
    try { unlinkSync(file); } catch { /* ignore */ }
  });

  if (others.length === 0) return null;
  const list = others.map((o) => `pid ${o.pid} on ${o.host} (${o.backend} storage, started ${o.startedAt})`).join("; ");
  const msg =
    `[storage] WARNING: another server process is using the same DATA_DIR (${dataDir}): ${list}. ` +
    `Missions, drones, messages and the other FileStorage collections are coordinated between processes by a lock file, ` +
    `but user accounts, login sessions, runtime state and queues under DATA_DIR are still kept per process, ` +
    `so changes made through one process can be overwritten by the other. Run one server per DATA_DIR.`;
  warn(msg);
  return msg;
}
