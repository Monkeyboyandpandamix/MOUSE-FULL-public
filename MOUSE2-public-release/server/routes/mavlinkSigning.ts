// Per-vehicle MAVLink2 signing keys (RI-S9b): provision, rotate, verify and
// remove the key a vehicle link signs with. Keys are made and kept on the
// server (server/mavlinkSigningStore.ts) and never leave it except to the
// vehicle itself and, in their environment, to the bridges that open its link.
// No response, log line or audit entry carries a key: only fingerprints.
//
// Every write acts on the vehicle and goes through the command lease (it is
// under /api/mavlink/); the permission is system_settings (middleware.ts).
import type { Express, Request, Response } from "express";
import path from "path";
import { safeSpawn as spawn } from "../bridge";
import {
  GLOBAL_KEY_ENV,
  SigningStoreError,
  globalSigningKey,
  keyFingerprint,
  linkIdentity,
  mavlinkSigningStore,
  type PublicEntry,
} from "../mavlinkSigningStore";
import { restartTelemetryStreamsOnLinks } from "../services/telemetryStream";
import { restartBridgesAfterKeyChange } from "../services/keyChangeRestart";
import { PYTHON_EXEC, SCRIPTS_DIR } from "./shared";
import { requestSession } from "./middleware";
import type { RouteDeps } from "./deps";

export const NEW_KEY_ENV = "MOUSE_MAVLINK_SIGNING_NEW_KEY";
const SIGNING_SCRIPT = "mavlink_signing.py";

/** Links with a key change running in this process. */
const inFlight = new Set<string>();

function actorOf(req: Request): string {
  const s = requestSession(req);
  return s ? `${s.name || s.userId} (${s.userId})` : "unknown";
}

type Holds = "new" | "old" | "unknown" | "none";

export interface SigningScriptResult {
  success: boolean;
  holds?: Holds;
  confirmed?: boolean;
  signedWithKey?: boolean;
  heard?: boolean;
  signed?: boolean | null;
  error?: string;
  message?: string;
}

/**
 * Run scripts/mavlink_signing.py with the keys in its environment (never argv).
 * The inherited MOUSE_MAVLINK_SIGNING_KEY is replaced by `current` (or removed),
 * so the script signs with exactly the key the caller chose.
 */
export function runSigningScript(
  connectionString: string,
  action: "rotate" | "disable" | "status" | "probe",
  keys: { current?: Buffer | null; next?: Buffer | null } = {},
  timeoutS = 8,
): Promise<SigningScriptResult> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env[GLOBAL_KEY_ENV];
  delete env[NEW_KEY_ENV];
  if (keys.current) env[GLOBAL_KEY_ENV] = keys.current.toString("hex");
  if (keys.next) env[NEW_KEY_ENV] = keys.next.toString("hex");
  const args = [path.join(SCRIPTS_DIR, SIGNING_SCRIPT), "--connection", connectionString, "--action", action, "--timeout", String(timeoutS)];
  return new Promise((resolve) => {
    const proc = spawn(PYTHON_EXEC, args, { env });
    let out = "";
    let err = "";
    proc.stdout.on("data", (d: Buffer) => {
      out += d.toString();
    });
    proc.stderr.on("data", (d: Buffer) => {
      err += d.toString();
      if (err.length > 4000) err = err.slice(-4000);
    });
    proc.on("close", () => {
      const line = out.trim().split("\n").reverse().find((l) => l.trim().startsWith("{"));
      if (line) {
        try {
          resolve(JSON.parse(line));
          return;
        } catch {
          /* fall through */
        }
      }
      // No answer: the process died or was killed. Nobody knows what reached the vehicle.
      resolve({ success: false, holds: "unknown", error: `The signing bridge gave no result${err ? `: ${err.trim().split("\n").pop()}` : ""}` });
    });
  });
}

function storeError(res: Response, err: unknown) {
  if (err instanceof SigningStoreError) return res.status(err.status).json({ success: false, error: err.message });
  console.warn(`[signing] ${(err as any)?.message || err}`);
  return res.status(500).json({ success: false, error: "Signing key store error" });
}

function linksOf(e: PublicEntry | null, link: string): string[] {
  return e ? [e.link, ...e.aliases] : [link];
}

function globalInfo() {
  const g = globalSigningKey();
  const info = { configured: Boolean(g), fingerprint: g ? keyFingerprint(g) : null };
  g?.fill(0);
  return info;
}

export function registerMavlinkSigningRoutes(app: Express, deps: Pick<RouteDeps, "pushDebugEvent">): void {
  // What is stored: per link, whether it has a key, its fingerprint and when it was set.
  app.get("/api/mavlink/signing", (_req, res) => {
    const store = mavlinkSigningStore();
    let keys: PublicEntry[] = [];
    let error: string | null = null;
    try {
      keys = store.list();
    } catch (err: any) {
      error = err instanceof SigningStoreError ? err.message : "Signing key store error";
    }
    let storeKeySource: "env" | "file" | null = null;
    try {
      storeKeySource = store.storeKeySource();
    } catch (err: any) {
      error = error ?? (err instanceof SigningStoreError ? err.message : "Signing key store error");
    }
    res.json({ success: error === null, error, global: globalInfo(), storeKeySource, keys, busy: Array.from(inFlight) });
  });

  app.get("/api/mavlink/signing/audit", (req, res) => {
    const limit = Math.max(1, Math.min(500, Number(req.query.limit) || 100));
    res.json({ success: true, entries: mavlinkSigningStore().recentAudit(limit) });
  });

  // Provision (link has no key yet) and rotate (it has one): the same safe sequence.
  const changeKey = (mode: "provision" | "rotate") => async (req: Request, res: Response) => {
    const connectionString = typeof req.body?.connectionString === "string" ? req.body.connectionString.trim() : "";
    let link: string;
    try {
      link = linkIdentity(connectionString);
    } catch (err) {
      return storeError(res, err);
    }
    const droneId = req.body?.droneId == null ? undefined : String(req.body.droneId);
    const aliases = Array.isArray(req.body?.aliases) ? req.body.aliases.map(String).slice(0, 8) : undefined;
    if (inFlight.has(link)) return res.status(409).json({ success: false, error: "A key change for this link is already running" });
    const store = mavlinkSigningStore();
    const actor = actorOf(req);
    inFlight.add(link);
    let begun: ReturnType<typeof store.beginRotation> | null = null;
    try {
      try {
        begun = store.beginRotation(connectionString, { droneId, aliases, actor, mode });
      } catch (err) {
        return storeError(res, err);
      }
      const previousFingerprint = begun.current ? keyFingerprint(begun.current) : null;
      const result = await runSigningScript(connectionString, "rotate", { current: begun.current, next: begun.next });
      const holds: "new" | "old" | "unknown" = result.holds === "new" || result.holds === "old" ? result.holds : "unknown";
      const entry = store.finishRotation(begun.link, holds, actor, result.success ? null : result.error ?? null);
      const ok = result.success === true && holds === "new";
      store.audit({
        event: mode,
        actor,
        link: begun.link,
        droneId: entry.droneId,
        fingerprint: begun.fingerprint,
        previousFingerprint,
        outcome: ok ? "confirmed" : `failed (vehicle holds ${holds === "new" ? "the new key" : holds === "old" ? "its previous key" : "an unknown key"})`,
        detail: ok ? `previous key from ${begun.currentSource}` : result.error,
      });
      deps.pushDebugEvent(ok ? "info" : "warn", "mavlink.signing", `Signing key ${mode} ${ok ? "confirmed" : "failed"}`, {
        link: begun.link,
        fingerprint: begun.fingerprint,
        holds,
      });
      const after = holds === "new" ? restartBridgesAfterKeyChange(linksOf(entry, begun.link)) : null;
      const restarted = after?.streams ?? [];
      if (ok) {
        return res.json({ success: true, entry, restartedStreams: restarted, restartedBridges: after, message: result.message });
      }
      const note =
        holds === "new"
          ? "The vehicle now holds the new key, so the server switched to it, but it did not answer a signed request: check the link."
          : holds === "old"
            ? "The vehicle kept its previous key; nothing changed on the server."
            : "Both keys are kept until you verify which one the vehicle holds (Verify).";
      return res.status(502).json({ success: false, error: result.error || "Key change failed", note, entry, restartedStreams: restarted, restartedBridges: after });
    } catch (err) {
      return storeError(res, err);
    } finally {
      begun?.current?.fill(0);
      begun?.next.fill(0);
      inFlight.delete(link);
    }
  };

  app.post("/api/mavlink/signing/provision", changeKey("provision"));
  app.post("/api/mavlink/signing/rotate", changeKey("rotate"));

  // Which key does the vehicle use? Settles an unconfirmed rotation; otherwise just checks the active key.
  app.post("/api/mavlink/signing/verify", async (req: Request, res: Response) => {
    const connectionString = typeof req.body?.connectionString === "string" ? req.body.connectionString.trim() : "";
    let link: string;
    try {
      link = linkIdentity(connectionString);
    } catch (err) {
      return storeError(res, err);
    }
    if (inFlight.has(link)) return res.status(409).json({ success: false, error: "A key change for this link is already running" });
    const store = mavlinkSigningStore();
    const actor = actorOf(req);
    inFlight.add(link);
    let keys: ReturnType<typeof store.candidateKeys> | null = null;
    try {
      try {
        keys = store.candidateKeys(connectionString);
      } catch (err) {
        return storeError(res, err);
      }
      const signsWith = async (k: Buffer | null) =>
        k ? (await runSigningScript(connectionString, "status", { current: k }, 6)).signedWithKey === true : false;

      let holds: Holds | "global" = "unknown";
      if (keys.pending && (await signsWith(keys.pending))) holds = "new";
      else if (keys.active && (await signsWith(keys.active))) holds = "old";
      else if (!keys.active && keys.global && (await signsWith(keys.global))) holds = "old";
      else {
        const p = await runSigningScript(connectionString, "probe", {}, 6);
        if (p.heard && p.signed === false) holds = "none";
      }

      let entry: PublicEntry | null = store.entryFor(connectionString);
      let restartedBridges: ReturnType<typeof restartBridgesAfterKeyChange> | null = null;
      if (keys.pending) {
        // A first provisioning with no previous key: an unsigned vehicle still holds "the old key" (none).
        const settle = holds === "new" ? "new" : holds === "old" || (holds === "none" && !keys.active && !keys.global) ? "old" : "unknown";
        entry = store.finishRotation(keys.link, settle, actor, settle === "unknown" ? "Verify could not tell which key the vehicle holds" : null);
        if (settle === "new") restartedBridges = restartBridgesAfterKeyChange(linksOf(entry, keys.link));
        store.audit({ event: "verify", actor, link: keys.link, droneId: entry.droneId, fingerprint: entry.fingerprint, outcome: `rotation settled: ${settle}` });
      } else {
        store.audit({ event: "verify", actor, link: keys.link, droneId: entry?.droneId ?? null, fingerprint: entry?.fingerprint ?? null, outcome: `vehicle ${holds === "old" ? "signs with the stored key" : holds === "none" ? "does not sign" : "not heard with the stored key"}` });
      }
      const signsWithStoredKey = entry?.state === "ok" && (holds === "new" || holds === "old");
      return res.json({
        success: true,
        signsWithStoredKey,
        vehicle: holds === "none" ? "unsigned" : holds === "unknown" ? "unknown" : "stored-key",
        entry,
        restartedBridges,
      });
    } catch (err) {
      return storeError(res, err);
    } finally {
      keys?.active?.fill(0);
      keys?.pending?.fill(0);
      keys?.global?.fill(0);
      inFlight.delete(link);
    }
  });

  // Turn signing off on the vehicle and drop the key; `forget: true` drops it without contacting the vehicle.
  app.post("/api/mavlink/signing/remove", async (req: Request, res: Response) => {
    const connectionString = typeof req.body?.connectionString === "string" ? req.body.connectionString.trim() : "";
    let link: string;
    try {
      link = linkIdentity(connectionString);
    } catch (err) {
      return storeError(res, err);
    }
    if (inFlight.has(link)) return res.status(409).json({ success: false, error: "A key change for this link is already running" });
    const store = mavlinkSigningStore();
    const actor = actorOf(req);
    const forget = req.body?.forget === true;
    const fallback = globalInfo().configured
      ? `Bridges on this link now use the global ${GLOBAL_KEY_ENV}; the vehicle must hold it too, or have signing off.`
      : null;
    inFlight.add(link);
    let keys: ReturnType<typeof store.candidateKeys> | null = null;
    try {
      try {
        keys = store.candidateKeys(connectionString);
      } catch (err) {
        return storeError(res, err);
      }
      const before = store.entryFor(connectionString);
      if (forget) {
        const removed = store.remove(connectionString);
        store.audit({ event: "forget", actor, link: removed.link, droneId: removed.droneId, fingerprint: removed.fingerprint, outcome: "removed from the server only" });
        const restarted = restartTelemetryStreamsOnLinks(linksOf(before, keys.link));
        return res.json({ success: true, removed, restartedStreams: restarted, note: fallback });
      }
      if (keys.pending) {
        return res.status(409).json({ success: false, error: "A key change on this link is unconfirmed; verify it first" });
      }
      const result = await runSigningScript(connectionString, "disable", { current: keys.active });
      if (result.success === true && result.holds === "none") {
        const removed = store.remove(connectionString);
        store.audit({ event: "remove", actor, link: removed.link, droneId: removed.droneId, fingerprint: removed.fingerprint, outcome: "vehicle signing off; key deleted" });
        const restarted = restartTelemetryStreamsOnLinks(linksOf(before, keys.link));
        return res.json({ success: true, removed, restartedStreams: restarted, note: fallback });
      }
      store.audit({
        event: "remove",
        actor,
        link: keys.link,
        droneId: before?.droneId ?? null,
        fingerprint: before?.fingerprint ?? null,
        outcome: `failed (vehicle ${result.holds === "old" ? "still signs with the key" : "state unknown"}); key kept`,
        detail: result.error,
      });
      return res.status(502).json({ success: false, error: result.error || "Could not turn signing off on the vehicle", note: "The key is kept.", entry: before });
    } catch (err) {
      return storeError(res, err);
    } finally {
      keys?.active?.fill(0);
      keys?.pending?.fill(0);
      keys?.global?.fill(0);
      inFlight.delete(link);
    }
  });
}

/** Startup note about where the store key lives (never the key). */
export function signingStoreStartupNote(): string | null {
  try {
    const store = mavlinkSigningStore();
    const entries = store.list();
    if (entries.length && store.storeKeySource() === "file") {
      return "[signing] Per-vehicle signing keys are sealed with a key file in DATA_DIR/secrets; set MOUSE_SIGNING_STORE_SECRET (before provisioning) to keep them unreadable from DATA_DIR alone.";
    }
    return null;
  } catch (err: any) {
    return `[signing] Signing key store: ${err?.message || err}`;
  }
}
