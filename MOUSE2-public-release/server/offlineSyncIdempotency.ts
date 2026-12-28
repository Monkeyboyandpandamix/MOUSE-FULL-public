import path from "path";
import { existsSync, mkdirSync, readFileSync } from "fs";
import { writeFileAtomicSync } from "./atomicFile";
import { resolveDataDir } from "./dataDir";

export interface SyncItemKey {
  clientRequestId: string;
}

export interface SyncResultRecord {
  status: "synced" | "failed" | "duplicate";
  error?: string;
}

const UUID_V4_OR_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DATA_DIR = resolveDataDir();
const IDEMPOTENCY_FILE = path.join(DATA_DIR, "offline_sync_idempotency.json");
/**
 * Results kept to answer a client that re-sends a queued item. A client
 * re-sends within minutes or hours of the first try, so only the most recent
 * results matter; the cap keeps the file and memory from growing forever.
 */
export const MAX_REMEMBERED_SYNC_RESULTS = 20_000;

export function normalizeClientRequestId(raw: unknown): string {
  const value = String(raw || "").trim().toLowerCase();
  if (!UUID_V4_OR_V7.test(value)) {
    throw new Error("clientRequestId must be a UUID");
  }
  return value;
}

export class OfflineSyncIdempotencyStore {
  private readonly results = new Map<string, SyncResultRecord>();
  private flushTimer: NodeJS.Timeout | null = null;

  constructor() {
    this.loadFromDisk();
  }

  private loadFromDisk() {
    try {
      if (!existsSync(IDEMPOTENCY_FILE)) return;
      const raw = readFileSync(IDEMPOTENCY_FILE, "utf-8");
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object") return;
      // Oldest first, as written, so trimming below drops the oldest.
      Object.entries(parsed).forEach(([key, value]) => {
        const record = value as SyncResultRecord;
        if (!record || typeof record !== "object") return;
        const status = String(record.status || "").trim();
        if (!["synced", "failed", "duplicate"].includes(status)) return;
        this.results.set(key, {
          status: status as SyncResultRecord["status"],
          error: record.error ? String(record.error) : undefined,
        });
      });
      this.trimToCap();
    } catch {
      // A damaged file only loses duplicate detection for already-sent items.
      console.warn(`[offline-sync] ignoring unreadable ${IDEMPOTENCY_FILE}`);
    }
  }

  private trimToCap() {
    while (this.results.size > MAX_REMEMBERED_SYNC_RESULTS) {
      const oldest = this.results.keys().next().value;
      if (oldest === undefined) break;
      this.results.delete(oldest);
    }
  }

  private persistToDisk() {
    try {
      mkdirSync(DATA_DIR, { recursive: true });
      const payload = Object.fromEntries(this.results.entries());
      writeFileAtomicSync(IDEMPOTENCY_FILE, JSON.stringify(payload));
    } catch (err: any) {
      // Non-fatal: the results are still held in memory.
      console.warn("[offline-sync] could not save idempotency results:", err?.message || err);
    }
  }

  private schedulePersist() {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.persistToDisk();
    }, 150);
  }

  get(clientRequestId: string): SyncResultRecord | null {
    return this.results.get(clientRequestId) || null;
  }

  set(clientRequestId: string, result: SyncResultRecord) {
    // Re-insert so the entry counts as newest when the cap trims.
    this.results.delete(clientRequestId);
    this.results.set(clientRequestId, result);
    this.trimToCap();
    this.schedulePersist();
  }
}
