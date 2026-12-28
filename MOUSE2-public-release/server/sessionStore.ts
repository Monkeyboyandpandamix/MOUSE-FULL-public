/**
 * Session store with Firebase Firestore persistence.
 * When Firebase is configured, sessions are stored in Firestore for multi-instance support.
 * Falls back to in-memory + file when Firebase is not available.
 */

import { readFile, writeFile } from "fs/promises";
import { existsSync, mkdirSync } from "fs";
import path from "path";
import { createHash } from "crypto";
import { getFirebaseAdminDb } from "./firebaseAdmin";
import { resolveDataDir } from "./dataDir";

const SESSION_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const COLLECTION = "gcs_sessions";

export interface ServerSession {
  userId: string;
  role: string;
  name: string;
  createdAt: number;
}

/**
 * Sessions are keyed by SHA-256(token), never by the raw bearer token, so the
 * runtime_sessions.json file, Firestore document IDs and memory dumps cannot be
 * replayed as credentials (AUD-SEC-002).
 */
const memoryCache = new Map<string, ServerSession>();

/**
 * RI-R2: with Firestore configured, several server instances share sessions.
 * A cached session is re-read from Firestore at most every SESSION_REVALIDATE_MS,
 * so a logout, revocation or role change made on another instance takes effect
 * here within that window instead of after the 24 h TTL.
 */
export const SESSION_REVALIDATE_MS = Math.max(1000, Number(process.env.SESSION_REVALIDATE_MS || 15_000));
const lastVerified = new Map<string, number>();

type SessionsChangedListener = () => void;
const changeListeners = new Set<SessionsChangedListener>();
/** Called after sessions are revoked or refreshed on this instance (e.g. to recheck WebSockets). */
export function onSessionsChanged(listener: SessionsChangedListener): () => void {
  changeListeners.add(listener);
  return () => changeListeners.delete(listener);
}
function notifyChanged(): void {
  for (const l of Array.from(changeListeners)) {
    try {
      l();
    } catch (err) {
      console.warn("[sessionStore] change listener failed:", err);
    }
  }
}

type FirestoreLike = {
  collection(name: string): any;
};
let dbOverride: FirestoreLike | null | undefined;
/** Test seam: replace the Firestore handle (null = no Firestore). Pass undefined to restore. */
export function __setSessionDbForTests(db: FirestoreLike | null | undefined): void {
  dbOverride = db;
}
function sessionDb(): FirestoreLike | null {
  return dbOverride !== undefined ? dbOverride : (getFirebaseAdminDb() as any);
}

export function sessionKey(token: string): string {
  return createHash("sha256").update(`mouse-session:${token}`).digest("hex");
}
const DATA_DIR = resolveDataDir();
const RUNTIME_SESSIONS_FILE = path.join(DATA_DIR, "runtime_sessions.json");

function isExpired(session: ServerSession): boolean {
  return Date.now() - session.createdAt > SESSION_TTL_MS;
}

/** Get session from memory, then Firestore on cache miss (for multi-instance). */
export async function getSession(token: string | undefined): Promise<ServerSession | null> {
  if (!token || typeof token !== "string") return null;
  const key = sessionKey(token);

  const cached = memoryCache.get(key);
  if (cached && isExpired(cached)) {
    memoryCache.delete(key);
    lastVerified.delete(key);
    void deleteSessionFirestore(key);
    return null;
  }

  const db = sessionDb();
  if (cached && (!db || Date.now() - (lastVerified.get(key) ?? 0) < SESSION_REVALIDATE_MS)) {
    return cached;
  }

  if (db) {
    try {
      const doc = await db.collection(COLLECTION).doc(key).get();
      if (doc.exists) {
        const raw = doc.data() as ServerSession;
        if (raw && raw.userId && !isExpired(raw)) {
          const data: ServerSession = {
            userId: String(raw.userId),
            role: String(raw.role || "viewer"),
            name: String(raw.name || "User"),
            createdAt: Number(raw.createdAt),
          };
          memoryCache.set(key, data);
          lastVerified.set(key, Date.now());
          return data;
        }
        void db.collection(COLLECTION).doc(key).delete().catch(console.error);
      }
      // Not in the shared store: revoked or logged out on another instance.
      if (cached) {
        memoryCache.delete(key);
        lastVerified.delete(key);
        void persistToFile();
      }
      return null;
    } catch (err) {
      // Firestore unavailable: keep serving the cached session rather than
      // logging every operator out mid-flight; revocation catches up once it is back.
      console.warn("[sessionStore] Firestore get failed:", err);
      if (cached) return cached;
    }
  }

  return null;
}

async function setSessionFirestore(key: string, session: ServerSession): Promise<void> {
  const db = sessionDb();
  if (!db) return;
  try {
    await db.collection(COLLECTION).doc(key).set({
      ...session,
      updatedAt: Date.now(),
    });
  } catch (err) {
    console.warn("[sessionStore] Firestore set failed:", err);
  }
}

async function deleteSessionFirestore(key: string): Promise<void> {
  const db = sessionDb();
  if (!db) return;
  try {
    await db.collection(COLLECTION).doc(key).delete();
  } catch (err) {
    console.warn("[sessionStore] Firestore delete failed:", err);
  }
}

/** Set session in memory, Firestore, and file. */
export async function setSession(token: string, session: ServerSession): Promise<void> {
  const key = sessionKey(token);
  memoryCache.set(key, session);
  lastVerified.set(key, Date.now());
  await setSessionFirestore(key, session);
  void persistToFile();
}

/** Delete session from all stores. */
export async function deleteSession(token: string): Promise<boolean> {
  if (!token) return false;
  const key = sessionKey(token);
  const had = memoryCache.has(key);
  memoryCache.delete(key);
  lastVerified.delete(key);
  // Always delete from the shared store: the session may have been created on
  // another instance and never cached here.
  await deleteSessionFirestore(key);
  if (had) void persistToFile();
  notifyChanged();
  return had;
}

/** Read-only view keyed by hashed session keys (not raw tokens). */
export function getSessionMap(): ReadonlyMap<string, ServerSession> {
  return memoryCache;
}

/** Synchronous memory-only lookup by raw token. */
export function getCachedSession(token: string | undefined): ServerSession | null {
  if (!token) return null;
  const key = sessionKey(token);
  const session = memoryCache.get(key);
  if (!session) return null;
  if (isExpired(session)) {
    memoryCache.delete(key);
    void deleteSessionFirestore(key);
    return null;
  }
  return session;
}

/** Test helper: drop all in-memory sessions. */
export function __resetSessionsForTests(): void {
  memoryCache.clear();
  lastVerified.clear();
}

/** Firestore documents for a user, including sessions created on other instances. */
async function userSessionDocs(userId: string): Promise<Array<{ id: string; data: ServerSession; ref: any }>> {
  const db = sessionDb();
  if (!db) return [];
  try {
    const snap = await db.collection(COLLECTION).where("userId", "==", userId).get();
    return snap.docs.map((d: any) => ({ id: d.id, data: d.data() as ServerSession, ref: d.ref }));
  } catch (err) {
    console.warn("[sessionStore] Firestore user query failed:", err);
    return [];
  }
}

export async function revokeUserSessions(userId: string): Promise<void> {
  const normalized = String(userId || "").trim();
  if (!normalized) return;
  for (const [key, session] of Array.from(memoryCache.entries())) {
    if (String(session.userId || "").trim() === normalized) {
      memoryCache.delete(key);
      lastVerified.delete(key);
      void deleteSessionFirestore(key);
    }
  }
  notifyChanged();
  void persistToFile();
  for (const doc of await userSessionDocs(normalized)) {
    await doc.ref.delete().catch((err: unknown) => console.warn("[sessionStore] Firestore delete failed:", err));
  }
}

export async function refreshUserSessions(userId: string, updates: Partial<Pick<ServerSession, "role" | "name">>): Promise<void> {
  const normalized = String(userId || "").trim();
  if (!normalized) return;
  const apply = (session: ServerSession): ServerSession => ({
    ...session,
    role: updates.role != null ? String(updates.role) : session.role,
    name: updates.name != null ? String(updates.name) : session.name,
  });
  for (const [key, session] of Array.from(memoryCache.entries())) {
    if (String(session.userId || "").trim() !== normalized) continue;
    const updated = apply(session);
    memoryCache.set(key, updated);
    void setSessionFirestore(key, updated);
  }
  notifyChanged();
  void persistToFile();
  for (const doc of await userSessionDocs(normalized)) {
    if (memoryCache.has(doc.id)) continue;
    await setSessionFirestore(doc.id, apply(doc.data));
  }
}

let persistTimer: ReturnType<typeof setTimeout> | null = null;

async function persistToFile(): Promise<void> {
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(async () => {
    persistTimer = null;
    try {
      mkdirSync(DATA_DIR, { recursive: true });
      const payload = {
        version: 1,
        savedAt: new Date().toISOString(),
        activeSessions: Object.fromEntries(memoryCache.entries()),
      };
      await writeFile(RUNTIME_SESSIONS_FILE, JSON.stringify(payload, null, 2), "utf-8");
    } catch (err) {
      console.warn("[sessionStore] file persist failed:", err);
    }
  }, 250);
}

/** Load sessions at startup: Firestore first (when configured), else file. */
export async function loadSessionsAtStartup(): Promise<void> {
  const db = sessionDb();
  if (db) {
    try {
      const snapshot = await db.collection(COLLECTION).get();
      const now = Date.now();
      let loaded = 0;
      for (const doc of snapshot.docs) {
        const data = doc.data() as ServerSession & { updatedAt?: number };
        if (!data || !data.userId || !data.createdAt) continue;
        if (now - data.createdAt > SESSION_TTL_MS) {
          void doc.ref.delete().catch(() => {});
          continue;
        }
        memoryCache.set(doc.id, {
          userId: data.userId,
          role: data.role || "viewer",
          name: data.name || "User",
          createdAt: data.createdAt,
        });
        loaded++;
      }
      if (loaded > 0) {
        console.log(`[sessionStore] Loaded ${loaded} sessions from Firestore`);
      }
      return;
    } catch (err) {
      console.warn("[sessionStore] Firestore load failed, falling back to file:", err);
    }
  }

  try {
    if (!existsSync(RUNTIME_SESSIONS_FILE)) return;
    const raw = await readFile(RUNTIME_SESSIONS_FILE, "utf-8");
    const parsed = JSON.parse(raw) as { activeSessions?: Record<string, ServerSession> };
    const sessions = parsed?.activeSessions && typeof parsed.activeSessions === "object" ? parsed.activeSessions : {};
    const now = Date.now();
    for (const [token, session] of Object.entries(sessions)) {
      const createdAt = Number((session as any)?.createdAt || 0);
      if (!token || !session || !createdAt) continue;
      if (now - createdAt > SESSION_TTL_MS) continue;
      memoryCache.set(token, {
        userId: String((session as any).userId || ""),
        role: String((session as any).role || "viewer"),
        name: String((session as any).name || "User"),
        createdAt,
      });
    }
  } catch (err) {
    console.warn("[sessionStore] file load failed:", err);
  }
}
