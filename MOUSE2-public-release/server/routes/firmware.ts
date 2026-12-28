// Routes moved out of server/routes.ts (registerRoutes) by script/extract-routes.ts.
import type { Express } from "express";
import { largeJsonBody } from "../largeBodyRoutes";
import { safeSpawn as spawn } from "../bridge";
import { assertAllowedUrlShape,firmwareAllowedHosts,guardedFetch } from "../netGuard";
import { mkdirSync } from "fs";
import { unlink, writeFile } from "fs/promises";
import path from "path";
import {
  PYTHON_EXEC,
  SCRIPTS_DIR,
  firmwareState,
  DATA_DIR,
  readFirmwareCatalog,
  writeFirmwareCatalog,
  scheduleRuntimeStatePersist,
} from "./shared";
import type { RouteDeps } from "./deps";

/** Keep at most this much of a firmware script's output (its result JSON is the last line). */
const FIRMWARE_OUTPUT_CAP = 64 * 1024;
const capTail = (buf: string, more: string) => {
  const next = buf + more;
  return next.length > FIRMWARE_OUTPUT_CAP ? next.slice(-FIRMWARE_OUTPUT_CAP) : next;
};

/** The script prints one JSON result; take the last line that parses. */
function lastJson(out: string): any {
  const lines = String(out || "").trim().split(/\r?\n/).reverse();
  for (const line of lines) {
    try {
      return JSON.parse(line);
    } catch {
      // not JSON: keep looking
    }
  }
  throw new Error("no JSON result");
}

/**
 * Runs scripts/mavlink_firmware.py and records the outcome in firmwareState
 * exactly once, whether the script exits or cannot be started at all.
 * Progress is not reported while it runs: the uploader runs as a black box
 * (its output is only read at the end), so any percentage would be made up.
 */
function runFirmwareScript(
  args: string[],
  labels: { ok: string; failed: string },
  onFinished?: () => void,
): void {
  const py = spawn(PYTHON_EXEC, [path.join(SCRIPTS_DIR, "mavlink_firmware.py"), ...args]);
  let out = "";
  let err = "";
  let finished = false;
  const finish = (ok: boolean, message: string) => {
    if (finished) return;
    finished = true;
    firmwareState.busy = false;
    firmwareState.progress = ok ? 100 : 0;
    firmwareState.status = ok ? "completed" : "failed";
    firmwareState.message = message;
    scheduleRuntimeStatePersist();
    try {
      onFinished?.();
    } catch {
      // cleanup must not change the recorded outcome
    }
  };
  py.stdout?.on("data", (d: Buffer) => (out = capTail(out, d.toString())));
  py.stderr?.on("data", (d: Buffer) => (err = capTail(err, d.toString())));
  // A script that cannot start (missing interpreter) may never emit 'close':
  // without this the state stayed "busy" and refused every later flash.
  py.on("error", (e: Error) => finish(false, `${labels.failed}: ${e?.message || "could not start the firmware tool"}`));
  py.on("close", () => {
    try {
      const parsed = lastJson(out);
      if (parsed?.success) return finish(true, parsed?.message || labels.ok);
      return finish(false, parsed?.error || err.trim() || labels.failed);
    } catch {
      return finish(false, err.trim() || labels.failed);
    }
  });
}

// Parsed here, after the auth gate, not by the 2 MB global parser (largeBodyRoutes.ts).
const flashBody = largeJsonBody("/api/firmware/flash");
const recoverBody = largeJsonBody("/api/firmware/recover-bootloader");

export function registerFirmwareRoutes(app: Express, deps: RouteDeps): void {
  app.get("/api/firmware/catalog", async (_req, res) => {
    try {
      const entries = await readFirmwareCatalog();
      res.json({ success: true, entries });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || "Failed to load firmware catalog" });
    }
  });

  app.post("/api/firmware/catalog", async (req, res) => {
    try {
      const entry = req.body || {};
      const id = String(entry.id || `fw-${Date.now()}`).trim();
      const name = String(entry.name || "").trim();
      const version = String(entry.version || "").trim();
      const fileUrl = String(entry.fileUrl || "").trim();
      const vehicle = String(entry.vehicle || "copter").trim();
      if (!name || !version || !fileUrl) {
        return res.status(400).json({ success: false, error: "name, version, fileUrl are required" });
      }
      try {
        assertAllowedUrlShape(fileUrl, firmwareAllowedHosts()); // RI-SEC1
      } catch (e: any) {
        return res.status(400).json({ success: false, error: `fileUrl rejected: ${e?.message}` });
      }
      const entries = await readFirmwareCatalog();
      const idx = entries.findIndex((e: any) => String(e.id) === id);
      const row = { id, name, version, vehicle, fileUrl, notes: String(entry.notes || ""), updatedAt: new Date().toISOString() };
      if (idx >= 0) entries[idx] = row;
      else entries.push(row);
      await writeFirmwareCatalog(entries);
      res.json({ success: true, entry: row });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || "Failed to update firmware catalog" });
    }
  });

  app.delete("/api/firmware/catalog/:id", async (req, res) => {
    try {
      const id = String(req.params.id || "").trim();
      const entries = await readFirmwareCatalog();
      const next = entries.filter((e: any) => String(e.id) !== id);
      await writeFirmwareCatalog(next);
      res.json({ success: true, removed: entries.length - next.length });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || "Failed to delete firmware catalog entry" });
    }
  });

  app.post("/api/firmware/catalog/install", async (req, res) => {
    try {
      const connectionString = String(req.body?.connectionString || "").trim();
      const id = String(req.body?.id || "").trim();
      if (!connectionString || !id) {
        return res.status(400).json({ success: false, error: "connectionString and id are required" });
      }
      const entries = await readFirmwareCatalog();
      const entry = entries.find((e: any) => String(e.id) === id);
      if (!entry) return res.status(404).json({ success: false, error: "catalog entry not found" });
      const url = String(entry.fileUrl || "");
      let buf: Buffer;
      try {
        // RI-SEC1: allowlisted HTTPS host, public addresses only, redirects re-checked, 32 MB cap.
        buf = await guardedFetch(url, { allowedHosts: firmwareAllowedHosts(), maxBytes: 32 * 1024 * 1024 });
      } catch (e: any) {
        return res.status(400).json({ success: false, error: `Firmware download refused: ${e?.message}` });
      }
      const filename = `${String(entry.name).replace(/\s+/g, "_")}-${String(entry.version)}.apj`;
      const asBase64 = buf.toString("base64");

      // Reuse existing flashing endpoint workflow.
      req.body.filename = filename;
      req.body.fileContentBase64 = asBase64;
      req.body.connectionString = connectionString;
      // Call through same logic by invoking client endpoint style (internal function duplication avoided).
      return res.json({ success: true, downloaded: true, filename, fileContentBase64: asBase64, note: "Use /api/firmware/flash with this payload" });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || "Failed to install firmware from catalog" });
    }
  });

  app.get("/api/firmware/status", async (_req, res) => {
    res.json({ success: true, state: firmwareState });
  });

  app.post("/api/firmware/flash", flashBody, async (req, res) => {
    try {
      if (firmwareState.busy) return res.status(409).json({ success: false, error: "Firmware operation already running" });
      const connectionString = String(req.body?.connectionString || "").trim();
      const filename = String(req.body?.filename || "").trim();
      const base64 = String(req.body?.fileContentBase64 || "");
      if (!connectionString) return res.status(400).json({ success: false, error: "connectionString is required" });
      if (!filename || !base64) return res.status(400).json({ success: false, error: "filename and fileContentBase64 are required" });
      if (!filename.endsWith(".apj") && !filename.endsWith(".px4")) {
        return res.status(400).json({ success: false, error: "Firmware must be .apj or .px4" });
      }

      // Claim the flasher before the first await. Two requests that both passed
      // the busy check while the image was being written would otherwise run
      // two uploaders against one bootloader.
      firmwareState.busy = true;
      firmwareState.progress = 0;
      firmwareState.status = "running";
      firmwareState.message = "Flashing firmware: the uploader reports no progress until it finishes (up to several minutes)";
      firmwareState.lastRunAt = new Date().toISOString();
      scheduleRuntimeStatePersist();

      const firmwareDir = path.join(DATA_DIR, "firmware");
      mkdirSync(firmwareDir, { recursive: true });
      const safeName = `${Date.now()}-${path.basename(filename).replace(/[^a-zA-Z0-9._-]/g, "_")}`;
      const fullPath = path.join(firmwareDir, safeName);
      await writeFile(fullPath, Buffer.from(base64, "base64"));

      runFirmwareScript(
        ["flash", "--connection", connectionString, "--file", fullPath],
        { ok: "Firmware uploaded", failed: "Firmware upload failed" },
        // Each flash wrote its own copy; without this they piled up in DATA_DIR.
        () => void unlink(fullPath).catch(() => {}),
      );

      res.json({ success: true, started: true });
    } catch (error: any) {
      firmwareState.busy = false;
      firmwareState.status = "failed";
      firmwareState.message = error?.message || "Firmware upload failed";
      firmwareState.progress = 0;
      scheduleRuntimeStatePersist();
      res.status(500).json({ success: false, error: firmwareState.message });
    }
  });

  app.post("/api/firmware/recover-bootloader", recoverBody, async (req, res) => {
    try {
      if (firmwareState.busy) return res.status(409).json({ success: false, error: "Firmware operation already running" });
      const connectionString = String(req.body?.connectionString || "").trim();
      if (!connectionString) return res.status(400).json({ success: false, error: "connectionString is required" });

      firmwareState.busy = true;
      firmwareState.progress = 0;
      firmwareState.status = "running";
      firmwareState.message = "Bootloader recovery running: no progress is reported until it finishes";
      firmwareState.lastRunAt = new Date().toISOString();
      scheduleRuntimeStatePersist();

      runFirmwareScript(["recover", "--connection", connectionString], {
        ok: "Bootloader recovery completed",
        failed: "Bootloader recovery failed",
      });
      res.json({ success: true, started: true });
    } catch (error: any) {
      firmwareState.busy = false;
      firmwareState.progress = 0;
      firmwareState.status = "failed";
      firmwareState.message = error?.message || "Bootloader recovery failed";
      scheduleRuntimeStatePersist();
      res.status(500).json({ success: false, error: firmwareState.message });
    }
  });
}
