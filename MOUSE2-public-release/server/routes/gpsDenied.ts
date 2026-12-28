// GPS-denied navigation: detect what the flight controller can navigate with
// without GPS, configure EKF3 source sets for it, install the on-board
// source switcher and switch source sets on request. See docs/GPS_DENIED.md.
import type { Express } from "express";
import path from "path";
import { readFile } from "fs/promises";
import { safeSpawn as spawn } from "../bridge";
import { PYTHON_EXEC, SCRIPTS_DIR } from "./shared";
import type { RouteDeps } from "./deps";
import {
  assessCapability,
  planSourceConfiguration,
  LUA_SCRIPT_NAME,
  type NavProbe,
  type ParamChange,
} from "@shared/gpsDenied";

export const ONBOARD_SCRIPT_PATH = path.join(SCRIPTS_DIR, "ardupilot", LUA_SCRIPT_NAME);

type BridgeResult = { ok: boolean; data: any; error: string | null };
type BridgeRunner = (args: string[]) => Promise<BridgeResult>;

const defaultRunner: BridgeRunner = (args) =>
  new Promise((resolve) => {
    const py = spawn(PYTHON_EXEC, [path.join(SCRIPTS_DIR, "mavlink_gps_denied.py"), ...args]);
    let out = "";
    let err = "";
    py.stdout.on("data", (d: Buffer) => (out += d.toString()));
    py.stderr.on("data", (d: Buffer) => (err += d.toString()));
    py.on("close", () => {
      const line = out.trim().split("\n").filter((l) => l.trim().startsWith("{")).pop() || "{}";
      try {
        const parsed = JSON.parse(line);
        resolve({ ok: Boolean(parsed?.success), data: parsed, error: parsed?.error || (parsed?.success ? null : err.slice(-500) || "bridge failed") });
      } catch {
        resolve({ ok: false, data: null, error: err.slice(-500) || "Invalid response from GPS-denied bridge" });
      }
    });
  });

let runner: BridgeRunner = defaultRunner;
/** Test seam: replace the pymavlink bridge. */
export function __setGpsDeniedBridgeForTests(r: BridgeRunner | null): void {
  runner = r ?? defaultRunner;
}

/** MAV_CMD_SET_EKF_SOURCE_SET through the bridge (also the unified "ekf_source_set" command). */
export async function setEkfSourceSet(connectionString: string, set: number): Promise<{ ok: boolean; error: string | null }> {
  if (![1, 2, 3].includes(set)) return { ok: false, error: "set must be 1, 2 or 3" };
  const r = await runner(["set-source", "--connection", connectionString, "--set", String(set)]);
  return { ok: r.ok, error: r.ok ? null : r.error || "Source set change failed" };
}

const listenSeconds = (v: unknown) => Math.max(3, Math.min(20, Number(v) || 6));

export function registerGpsDeniedRoutes(app: Express, deps: RouteDeps): void {
  const probe = async (connectionString: string, listenS: number) => {
    const r = await runner(["probe", "--connection", connectionString, "--listen-s", String(listenS), "--timeout", "10"]);
    if (!r.ok) return { ok: false as const, error: r.error || "Probe failed" };
    const p = r.data as NavProbe;
    return { ok: true as const, probe: p, capability: assessCapability(p) };
  };

  const requireDisarmed = async (connectionString: string): Promise<string | null> => {
    const disarmed = await deps.runMavlinkVehicleControl(["action", "--connection", connectionString, "--action", "require_disarmed", "--timeout", "4"]);
    return disarmed.ok ? null : disarmed.error || "Could not confirm the vehicle is disarmed";
  };

  const writeParams = async (connectionString: string, items: ParamChange[]) => {
    const applied: Array<{ name: string; value: number }> = [];
    const failed: Array<{ name: string; value: number; error: string }> = [];
    for (const item of items) {
      const r = await deps.runMavlinkParamBridge(["set", "--connection", connectionString, "--name", item.name, "--value", String(item.value), "--timeout", "6"]);
      const echoed = Number(r?.data?.value);
      if (r.ok && Number.isFinite(echoed) && Math.abs(echoed - item.value) < 1e-3) applied.push({ name: item.name, value: echoed });
      else failed.push({ name: item.name, value: item.value, error: r.ok ? `read back ${r?.data?.value}` : r.error || "set failed" });
    }
    return { applied, failed };
  };

  /**
   * PX4: typed writes through the GPS-denied bridge (PX4 refuses a REAL32 write
   * to an INT32 parameter, which is what the generic parameter bridge sends).
   */
  const writePx4Params = async (connectionString: string, items: ParamChange[]) => {
    if (!items.length) return { applied: [] as Array<{ name: string; value: number }>, failed: [] as Array<{ name: string; value: number; error: string }> };
    const r = await runner(["set-params", "--connection", connectionString, "--params",
      JSON.stringify(items.map((i) => ({ name: i.name, value: i.value }))), "--timeout", "6"]);
    const applied: Array<{ name: string; value: number }> = Array.isArray(r.data?.applied) ? r.data.applied : [];
    const failed: Array<{ name: string; value: number; error: string }> = Array.isArray(r.data?.failed) ? r.data.failed : [];
    // A bridge that failed outright reports nothing per parameter: every write counts as failed.
    for (const i of items) {
      if (!applied.some((a) => a.name === i.name) && !failed.some((f) => f.name === i.name)) {
        failed.push({ name: i.name, value: i.value, error: r.error || "not confirmed" });
      }
    }
    return { applied: applied.filter((a) => items.some((i) => i.name === a.name && Math.abs(Number(a.value) - i.value) < 1e-3)), failed };
  };

  /** What is fitted and working, and the configuration that would be applied (read-only). */
  app.get("/api/gps-denied/capability", async (req, res) => {
    const connectionString = String(req.query.connectionString || "").trim();
    if (!connectionString) return res.status(400).json({ success: false, error: "connectionString is required" });
    const r = await probe(connectionString, listenSeconds(req.query.listenS));
    if (!r.ok) return res.status(502).json({ success: false, error: r.error });
    const plan = planSourceConfiguration(r.capability, r.probe.params);
    res.json({ success: true, capability: r.capability, plan });
  });

  /**
   * Configure EKF3 source sets (+ failsafe, + on-board switcher) for what is
   * fitted. dryRun defaults to true: nothing is written unless dryRun is false.
   * Refused (422) when no usable non-GPS sensor is fitted, unless failsafeOnly.
   */
  app.post("/api/gps-denied/configure", async (req, res) => {
    const connectionString = String(req.body?.connectionString || "").trim();
    if (!connectionString) return res.status(400).json({ success: false, error: "connectionString is required" });
    const dryRun = req.body?.dryRun !== false;
    const failsafeOnly = req.body?.failsafeOnly === true;
    const installScript = req.body?.installScript !== false;
    const evDelayRaw = req.body?.evDelayMs;
    const evDelayMs = evDelayRaw == null ? undefined : Number(evDelayRaw);
    if (evDelayMs !== undefined && !(Number.isFinite(evDelayMs) && evDelayMs >= 0 && evDelayMs <= 300)) {
      return res.status(400).json({ success: false, error: "evDelayMs must be 0-300" });
    }
    const r = await probe(connectionString, listenSeconds(req.body?.listenS));
    if (!r.ok) return res.status(502).json({ success: false, error: r.error });
    const px4 = r.capability.autopilot === "px4";
    const plan = planSourceConfiguration(r.capability, r.probe.params, { onboardSwitcher: installScript && !px4, failsafeOnly, evDelayMs, visionFitted: req.body?.visionFitted === true });
    if (!plan.ok) {
      return res.status(422).json({ success: false, refused: true, error: plan.refusedReason, capability: r.capability, plan });
    }
    if (dryRun) return res.json({ success: true, dryRun: true, capability: r.capability, plan });

    const armedError = await requireDisarmed(connectionString);
    if (armedError) return res.status(409).json({ success: false, error: armedError });

    const { applied, failed } = px4 ? await writePx4Params(connectionString, plan.changes) : await writeParams(connectionString, plan.changes);
    let script: any = null;
    const wantsScript = installScript && !failsafeOnly && plan.scriptParams.length > 0;
    if (wantsScript) {
      const up = await runner(["install-script", "--connection", connectionString, "--file", ONBOARD_SCRIPT_PATH, "--restart", "--timeout", "10"]);
      script = up.ok ? { installed: true, remotePath: up.data?.remotePath, scriptingRestarted: up.data?.scriptingRestarted ?? null } : { installed: false, error: up.error };
    }
    // The switcher's own parameters exist only once the script has run.
    const scriptPresent = plan.scriptParams.filter((p) => p.current != null && Math.abs(p.current - p.value) > 1e-6);
    const scriptWrite = wantsScript ? await writeParams(connectionString, scriptPresent) : { applied: [], failed: [] };
    const pendingScriptParams = wantsScript ? plan.scriptParams.filter((p) => p.current == null).map((p) => p.name) : [];

    deps.pushDebugEvent(failed.length ? "warn" : "info", "gps-denied.configure", "GPS-denied navigation configured", {
      combination: plan.combination,
      applied: applied.length,
      failed: failed.length,
      script: script?.installed ?? null,
    });
    res.json({
      success: failed.length === 0 && (!script || script.installed),
      dryRun: false,
      plan,
      applied: [...applied, ...scriptWrite.applied],
      failed: [...failed, ...scriptWrite.failed],
      script,
      pendingScriptParams,
      rebootRequired: plan.requiresReboot || pendingScriptParams.length > 0,
      nextSteps: px4
        ? [
            ...(plan.requiresReboot ? ["Reboot the flight controller (EKF2_HGT_REF / EKF2_EV_DELAY only take effect after a reboot), then run this check again."] : []),
            "Verify on the ground: with the sensors running, check that the fused sources include optical flow / vision next to GPS before flying.",
          ]
        : [
            ...(plan.requiresReboot || pendingScriptParams.length ? ["Reboot the flight controller, then run this check again to confirm (the switcher's GDN_* parameters appear after it has run once)."] : []),
            "Verify on the ground: cover the GPS or disable it and watch the navigation source change before flying.",
          ],
    });
  });

  /** Switch the EKF source set now (MAV_CMD_SET_EKF_SOURCE_SET). */
  app.post("/api/gps-denied/source-set", async (req, res) => {
    const connectionString = String(req.body?.connectionString || "").trim();
    const set = Number(req.body?.set);
    if (!connectionString) return res.status(400).json({ success: false, error: "connectionString is required" });
    if (![1, 2, 3].includes(set)) return res.status(400).json({ success: false, error: "set must be 1, 2 or 3" });
    const r = await setEkfSourceSet(connectionString, set);
    deps.pushDebugEvent(r.ok ? "info" : "warn", "gps-denied.source-set", `EKF source set ${set} ${r.ok ? "accepted" : "refused"}`, { error: r.error });
    if (!r.ok) return res.status(502).json({ success: false, error: r.error || "Source set change failed" });
    res.json({ success: true, set });
  });

  /** The on-board switcher, for a manual install (copy to APM/scripts/ on the SD card). */
  app.get("/api/gps-denied/onboard-script", async (_req, res) => {
    try {
      const text = await readFile(ONBOARD_SCRIPT_PATH, "utf-8");
      res.setHeader("Content-Type", "text/x-lua; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="${LUA_SCRIPT_NAME}"`);
      res.send(text);
    } catch {
      res.status(500).json({ success: false, error: "On-board script not found" });
    }
  });
}
