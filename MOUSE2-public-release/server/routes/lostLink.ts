// Lost-link failsafe ("no signal follow-back"): configure the flight controller
// to retrace its path home (or return/land) by itself when the ground link or
// the RC link is lost. See server/services/lostLink.ts.
import type { Express } from "express";
import { getVehicleAdapter } from "../hal";
import {
  checkGcsHeartbeat,
  copterFsOptions,
  isVtolMavType,
  parseLostLinkOptions,
  planLostLink,
  planMatches,
  vehicleClassFromMavType,
  type LostLinkOptions,
} from "../services/lostLink";
import {
  missionWithReturnPath,
  planeMinLegM,
  planeReturnPathStatus,
  px4MissionRouteStatus,
  type PlaneReturnPathStatus,
  type Px4MissionRouteStatus,
} from "../services/retrace";
import { getRetraceMissionBridge } from "../services/retraceBridge";
import type { RouteDeps } from "./deps";

type Adapter = ReturnType<typeof getVehicleAdapter>;

async function readNumber(adapter: Adapter, connectionString: string, name: string): Promise<number | null> {
  const v = await adapter.getParam(connectionString, name);
  return v.ok && Number.isFinite(Number(v.data.value)) ? Number(v.data.value) : null;
}

/** RTL_AUTOLAND values that already use mission landing sequences the retrace would replace. */
function planeAutolandConflict(current: number | null): string | null {
  if (current === null) return "Could not read RTL_AUTOLAND; nothing written";
  if (current === 0 || current === 4) return null;
  return (
    `RTL_AUTOLAND is ${current}: RTL already uses a DO_LAND_START landing sequence. The route retrace would replace it ` +
    "(RTL_AUTOLAND 4), so it is not set up automatically; choose 'Return home directly', or set RTL_AUTOLAND to 0 yourself first."
  );
}

async function planeLegLength(adapter: Adapter, connectionString: string): Promise<number | null> {
  const wpRadius = await readNumber(adapter, connectionString, "WP_RADIUS");
  const loiterRadius = await readNumber(adapter, connectionString, "WP_LOITER_RAD");
  return wpRadius === null || loiterRadius === null ? null : planeMinLegM(wpRadius, loiterRadius);
}

const HEARTBEAT_NOTE =
  "The ground-link failsafe only works while the vehicle hears ground-station heartbeats: keep the telemetry stream " +
  "running for this drone (Geofencing panel, or MOUSE_TELEMETRY_STREAMS). Stopping the stream in flight counts as losing the link.";

/** LOST-LINK-b: does the vehicle count this server's heartbeats (ArduPilot only)? */
async function gcsHeartbeatCheck(adapter: ReturnType<typeof getVehicleAdapter>, connectionString: string, autopilot: string) {
  if (autopilot !== "ardupilot") return null; // PX4 counts any GCS-type heartbeat for its data-link loss
  const read = async (name: string) => {
    const v = await adapter.getParam(connectionString, name);
    return v.ok && Number.isFinite(Number(v.data.value)) ? Number(v.data.value) : null;
  };
  let sysid = await read("MAV_GCS_SYSID");
  if (sysid === null) sysid = await read("SYSID_MYGCS"); // firmware before the rename
  const high = sysid === null ? null : await read("MAV_GCS_SYSID_HI");
  return checkGcsHeartbeat(sysid, high);
}

async function identifyAndPlan(connectionString: string, options: LostLinkOptions) {
  const adapter = getVehicleAdapter({ connectionString });
  const id = await adapter.identify(connectionString);
  if (!id.ok) return { ok: false as const, status: 502, error: id.error || "Could not reach the vehicle" };
  const vehicle = vehicleClassFromMavType(id.data.mavType);
  const planned = planLostLink(id.data.autopilot, vehicle, options, { vtol: isVtolMavType(id.data.mavType) });
  if (!planned.ok) return { ok: false as const, status: 422, error: planned.error };
  return { ok: true as const, adapter, identity: id.data, plan: planned.plan };
}

export function registerLostLinkRoutes(app: Express, _deps: RouteDeps): void {
  // What the vehicle does now on link loss, and what the chosen plan would change.
  app.get("/api/mavlink/failsafe/lost-link", async (req, res) => {
    const connectionString = String(req.query.connectionString || "").trim();
    if (!connectionString) return res.status(400).json({ success: false, error: "connectionString is required" });
    const parsed = parseLostLinkOptions(req.query);
    if (!parsed.ok) return res.status(400).json({ success: false, error: parsed.error });
    const r = await identifyAndPlan(connectionString, parsed.options);
    if (!r.ok) return res.status(r.status).json({ success: false, error: r.error });

    const names = [...Object.keys(r.plan.params), ...r.plan.needsCurrent];
    const current: Record<string, number | null> = {};
    for (const name of names) {
      const v = await r.adapter.getParam(connectionString, name);
      current[name] = v.ok ? Number(v.data.value) : null;
    }
    const mismatches = planMatches(r.plan, current);
    const gcsHeartbeat = await gcsHeartbeatCheck(r.adapter, connectionString, r.plan.autopilot);
    const warnings: string[] = [];
    let retraceRoute: (PlaneReturnPathStatus & { method: "plane-return-path" }) | (Px4MissionRouteStatus & { method: "px4-mission-reverse" }) | { method: string; error: string } | null = null;
    if (r.plan.retraceMethod === "plane-return-path") {
      const conflict = planeAutolandConflict(current.RTL_AUTOLAND ?? null);
      if (conflict && current.RTL_AUTOLAND !== null) warnings.push(conflict);
      const minLegM = current.WP_RADIUS != null && current.WP_LOITER_RAD != null ? planeMinLegM(current.WP_RADIUS, current.WP_LOITER_RAD) : null;
      const read = minLegM === null ? null : await getRetraceMissionBridge().read(connectionString);
      if (minLegM === null) retraceRoute = { method: "plane-return-path", error: "Could not read WP_RADIUS / WP_LOITER_RAD" };
      else if (!read!.ok) retraceRoute = { method: "plane-return-path", error: `Could not read the mission: ${read!.error}` };
      else retraceRoute = { method: "plane-return-path", ...planeReturnPathStatus(read!.data.items, read!.data.home, { minLegM }) };
      if (!("ready" in retraceRoute) || !retraceRoute.ready) mismatches.push("return path (mission)");
    } else if (r.plan.retraceMethod === "px4-mission-reverse") {
      const read = await getRetraceMissionBridge().read(connectionString);
      retraceRoute = read.ok
        ? { method: "px4-mission-reverse", ...px4MissionRouteStatus(read.data.items) }
        : { method: "px4-mission-reverse", error: `Could not read the mission: ${read.error}` };
    }
    if (r.plan.autopilot === "px4" && r.plan.params.NAV_DLL_ACT !== undefined) {
      // Reported, never changed: the operator chose these exceptions.
      const except = await readNumber(r.adapter, connectionString, "COM_DLL_EXCEPT");
      if (except !== null && (Math.trunc(except) & 0b11) !== 0) {
        warnings.push(
          `COM_DLL_EXCEPT is ${Math.trunc(except)}: PX4 ignores a lost ground link in ${Math.trunc(except) & 1 ? "Mission" : "Auto"} modes, ` +
            "so the vehicle keeps flying its mission instead of returning.",
        );
      }
    }
    res.json({
      success: true,
      autopilot: r.plan.autopilot,
      vehicle: r.plan.vehicle,
      armed: r.identity.armed,
      configured: mismatches.length === 0 && gcsHeartbeat?.accepted !== false,
      gcsHeartbeat,
      mismatches,
      current,
      plan: r.plan,
      retraceRoute,
      warnings,
      heartbeatNote: HEARTBEAT_NOTE,
    });
  });

  // Write the plan to the flight controller (disarmed only). dryRun: plan only.
  app.post("/api/mavlink/failsafe/lost-link", async (req, res) => {
    const connectionString = String(req.body?.connectionString || "").trim();
    if (!connectionString) return res.status(400).json({ success: false, error: "connectionString is required" });
    const parsed = parseLostLinkOptions(req.body);
    if (!parsed.ok) return res.status(400).json({ success: false, error: parsed.error });
    const r = await identifyAndPlan(connectionString, parsed.options);
    if (!r.ok) return res.status(r.status).json({ success: false, error: r.error });
    if (req.body?.dryRun === true) {
      return res.json({ success: true, dryRun: true, plan: r.plan, heartbeatNote: HEARTBEAT_NOTE });
    }
    // Failsafe settings change what the vehicle does in flight: only while disarmed.
    if (r.identity.armed !== false) {
      return res.status(409).json({
        success: false,
        error: r.identity.armed ? "Vehicle is armed: change failsafe settings on the ground" : "Could not confirm the vehicle is disarmed",
      });
    }

    // ArduPlane retrace: append the return path to the mission first (read back by
    // the bridge). Every refusal happens before anything is written.
    let returnPath: { waypoints: number; items: number } | null = null;
    if (r.plan.retraceMethod === "plane-return-path") {
      const conflict = planeAutolandConflict(await readNumber(r.adapter, connectionString, "RTL_AUTOLAND"));
      if (conflict) return res.status(409).json({ success: false, error: conflict });
      const minLegM = await planeLegLength(r.adapter, connectionString);
      if (minLegM === null) {
        return res.status(502).json({ success: false, error: "Could not read WP_RADIUS / WP_LOITER_RAD; nothing written" });
      }
      const bridge = getRetraceMissionBridge();
      const read = await bridge.read(connectionString);
      if (!read.ok) return res.status(502).json({ success: false, error: `Could not read the mission: ${read.error}; nothing written` });
      if (read.data.autopilot !== "ardupilot") {
        return res.status(502).json({ success: false, error: "The mission link reports a different autopilot; nothing written" });
      }
      const built = missionWithReturnPath(read.data.items, read.data.home, { minLegM });
      if (!built.ok) return res.status(422).json({ success: false, error: built.error });
      const wrote = await bridge.write(connectionString, read.data.items, built.mission);
      if (!wrote.ok) {
        return res.status(502).json({ success: false, error: `Return path not written: ${wrote.error}. Failsafe parameters were not changed.` });
      }
      returnPath = { waypoints: built.points.length, items: built.mission.length - built.baseCount };
    }

    const writes: Record<string, number> = { ...r.plan.params };
    if (r.plan.needsCurrent.includes("FS_OPTIONS")) {
      const cur = await r.adapter.getParam(connectionString, "FS_OPTIONS");
      if (!cur.ok) {
        return res.status(502).json({ success: false, error: `Could not read FS_OPTIONS: ${cur.error || "no reply"}; nothing written` });
      }
      writes.FS_OPTIONS = copterFsOptions(Number(cur.data.value));
    }

    const applied: Array<{ name: string; value: number }> = [];
    const failed: Array<{ name: string; value: number; error: string }> = [];
    for (const [name, value] of Object.entries(writes)) {
      const w = await r.adapter.setParam(connectionString, name, value);
      if (w.ok && Math.abs(Number(w.data.value) - value) < 1e-6) applied.push({ name, value });
      else failed.push({ name, value, error: w.ok ? `vehicle kept ${w.data.value}` : w.error || "set failed" });
    }
    // The settings are written either way; a vehicle that ignores our heartbeats is reported, not changed
    // (MAV_GCS_SYSID is shared with the operator's other ground stations).
    const gcsHeartbeat = await gcsHeartbeatCheck(r.adapter, connectionString, r.plan.autopilot);
    res.status(failed.length ? 502 : 200).json({
      success: failed.length === 0,
      gcsHeartbeat,
      autopilot: r.plan.autopilot,
      vehicle: r.plan.vehicle,
      summary: r.plan.summary,
      retraceSupported: r.plan.retraceSupported,
      retraceMethod: r.plan.retraceMethod,
      returnPath,
      notes: r.plan.notes,
      applied,
      failed,
      heartbeatNote: HEARTBEAT_NOTE,
    });
  });
}
