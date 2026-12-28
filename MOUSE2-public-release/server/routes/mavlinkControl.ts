// Routes moved out of server/routes.ts (registerRoutes) by script/extract-routes.ts.
import { takeoffAltitudeError } from "../services/takeoffLimits";
import type { Express } from "express";
import { sendManualSetpoint,supportsPersistentSession } from "../services/manualControlSession";
import { submitManualOneShot } from "../services/manualPreemption";
import {
appendCloudDocument,logCloudErr,
publishCloudRealtime
} from "../cloudSync";
import { rateLimitMiddleware } from "../rateLimit";
import {
requestSession
} from "../routes/middleware";
import type { RouteDeps } from "./deps";
import { asLegacyResult, getVehicleAdapter, type VehicleAction } from "../hal";

/**
 * Vehicle commands go through the vehicle adapter (server/hal). Manual control
 * (/manual-control) stays on deps.runMavlinkVehicleControl: its one-shot
 * processes are tracked and pre-empted per link (RI-S5b), which the adapter's
 * request/response calls do not model.
 */
async function swarmCommand(connectionString: string, action: string, mode: string) {
  const command: VehicleAction =
    action === "set_mode" ? { action: "set_mode", mode } : { action: action as "arm" | "disarm" | "reboot", ...(mode ? { mode } : {}) };
  return asLegacyResult(await getVehicleAdapter({ connectionString }).sendCommand(connectionString, command, { timeoutS: 8 }));
}

export function registerMavlinkControlRoutes(app: Express, deps: RouteDeps): void {
  app.post("/api/mavlink/command", async (req, res) => {
    try {
      const { command, params } = req.body;
      if (!command) return res.status(400).json({ success: false, error: "command is required" });
      deps.pushDebugEvent("info", "mavlink.command", "Command dispatch requested", {
        command,
        hasParams: Boolean(params && typeof params === "object"),
      });

      if (command === "gimbal_control") {
        const pitch = Math.max(-90, Math.min(30, Number(params?.pitch ?? -45)));
        const yaw = Math.max(-180, Math.min(180, Number(params?.yaw ?? 0)));
        const connectionString = String(
          req.body?.connectionString || req.query.connectionString || process.env.MAVLINK_CONNECTION || "",
        ).trim();

        if (!connectionString) {
          deps.pushDebugEvent("warn", "mavlink.command", "Gimbal command rejected without MAVLink connection", {
            command,
            hardware: false,
            pitch,
            yaw,
          });
          return res.status(400).json({
            success: false,
            error: "connectionString is required for gimbal control",
            hardware: false,
            command,
            pitch,
            yaw,
          });
        }

        const bridgeResult = asLegacyResult(
          await getVehicleAdapter({ connectionString }).sendCommand(connectionString, { action: "gimbal", pitch, yaw }, { timeoutS: 10 }),
        );
        if (!bridgeResult.ok || bridgeResult.data?.success !== true) {
          const errorMessage = bridgeResult.error || bridgeResult.data?.error || "Gimbal command failed";
          deps.pushDebugEvent("error", "mavlink.command", "Gimbal command failed", {
            command,
            connectionString,
            pitch,
            yaw,
            error: errorMessage,
          });
          return res.status(500).json({
            success: false,
            error: errorMessage,
            hardware: true,
            command,
            pitch,
            yaw,
          });
        }
        if (bridgeResult.data?.ack == null) {
          deps.pushDebugEvent("warn", "mavlink.command", "Gimbal command missing ACK", {
            command,
            connectionString,
            pitch,
            yaw,
          });
          return res.status(502).json({
            success: false,
            error: "Gimbal command did not receive FC ACK",
            hardware: true,
            command,
            pitch,
            yaw,
          });
        }
        deps.pushDebugEvent("success", "mavlink.command", "Gimbal command acknowledged", {
          command,
          hardware: true,
          connectionString,
          pitch,
          yaw,
          ack: bridgeResult.data?.ack,
        });
        return res.json({
          success: true,
          command,
          pitch,
          yaw,
          ack: bridgeResult.data?.ack,
          hardware: true,
        });
      }

      deps.pushDebugEvent("warn", "mavlink.command", "Unknown command rejected", { command });
      return res.status(400).json({ success: false, error: `Unknown command: ${command}` });
    } catch (err: any) {
      deps.pushDebugEvent("error", "mavlink.command", "Command dispatch failed", {
        error: err?.message || String(err),
      });
      res.status(500).json({ success: false, error: err.message });
    }
  });

  app.post("/api/mavlink/vehicle/action", rateLimitMiddleware, async (req, res) => {
    try {
      const connectionString = String(req.body?.connectionString || "").trim();
      const action = String(req.body?.action || "").trim().toLowerCase();
      const mode = String(req.body?.mode || "").trim().toUpperCase();
      if (!connectionString) return res.status(400).json({ success: false, error: "connectionString is required" });
      if (!["arm", "disarm", "set_mode", "reboot", "takeoff", "gimbal"].includes(action)) {
        return res.status(400).json({ success: false, error: "action must be arm|disarm|set_mode|reboot|takeoff|gimbal" });
      }
      if (action === "set_mode" && !mode) {
        return res.status(400).json({ success: false, error: "mode is required for set_mode" });
      }
      if (action === "takeoff") {
        const altitudeProblem = takeoffAltitudeError(req.body?.altitude ?? 20);
        if (altitudeProblem) {
          return res.status(400).json({ success: false, error: altitudeProblem });
        }
      }
      const altitude = Number(req.body?.altitude ?? 20);
      const pitch = Number(req.body?.pitch ?? -45);
      const yaw = Number(req.body?.yaw ?? 0);

      deps.pushDebugEvent("info", "mavlink.vehicle_action", "Vehicle action dispatch requested", {
        action,
        mode: mode || null,
        connectionString,
      });
      // The bridge gets what it always got: a given mode on any action (it echoes
      // it in its result), the altitude for takeoff, pitch and yaw for gimbal.
      const withMode = mode ? { mode } : {};
      const command: VehicleAction =
        action === "set_mode"
          ? { action: "set_mode", mode }
          : action === "takeoff"
            ? { action: "takeoff", altitude, ...withMode }
            : action === "gimbal"
              ? { action: "gimbal", pitch, yaw, ...withMode }
              : { action: action as "arm" | "disarm" | "reboot", ...withMode };
      const result = asLegacyResult(await getVehicleAdapter({ connectionString }).sendCommand(connectionString, command, { timeoutS: 8 }));
      if (!result.ok) {
        deps.pushDebugEvent("error", "mavlink.vehicle_action", "Vehicle action failed", {
          action,
          mode: mode || null,
          connectionString,
          error: result.error || "Vehicle action failed",
        });
        return res.status(500).json({ success: false, error: result.error || "Vehicle action failed" });
      }
      void publishCloudRealtime("vehicle_command", { connectionString, action, mode: mode || null, result: result.data }).catch(logCloudErr);
      void appendCloudDocument("vehicle_commands", { connectionString, action, mode: mode || null, result: result.data, timestamp: new Date().toISOString() }, { session: requestSession(req) }).catch(logCloudErr);
      deps.pushDebugEvent("success", "mavlink.vehicle_action", "Vehicle action dispatched successfully", {
        action,
        mode: mode || null,
        connectionString,
        ack: result.data?.ack ?? null,
      });
      res.json({ success: true, result: result.data });
    } catch (error: any) {
      deps.pushDebugEvent("error", "mavlink.vehicle_action", "Vehicle action failed with exception", {
        error: error?.message || String(error),
      });
      res.status(500).json({ success: false, error: error?.message || "Vehicle action failed" });
    }
  });

  app.post("/api/mavlink/manual-control", async (req, res) => {
    try {
      const connectionString = String(req.body?.connectionString || "").trim();
      if (!connectionString) return res.status(400).json({ success: false, error: "connectionString is required" });

      // Clamp ALL manual-control values to MAVLink-safe ranges before
      // shelling out to the python bridge. A corrupted gamepad mapping
      // (axis scale of 9999) or a malicious client could otherwise push
      // wildly out-of-range values into the flight controller. MAVLink
      // MANUAL_CONTROL spec: x/y/r ∈ [-1000, 1000], z ∈ [0, 1000].
      const clamp = (v: unknown, lo: number, hi: number, fallback: number) => {
        const n = Number(v);
        if (!Number.isFinite(n)) return fallback;
        return Math.max(lo, Math.min(hi, n));
      };
      const x = clamp(req.body?.x, -1000, 1000, 0);
      const y = clamp(req.body?.y, -1000, 1000, 0);
      const z = clamp(req.body?.z, 0, 1000, 500);
      const r = clamp(req.body?.r, -1000, 1000, 0);
      const buttons = clamp(req.body?.buttons, 0, 65535, 0);
      const durationMs = clamp(req.body?.durationMs, 50, 2000, 400);

      // RI-S5: on shareable links keep one MAVLink session open and re-send the
      // latest setpoint continuously until it expires (durationMs + a margin that
      // covers the gap to the next request).
      if (supportsPersistentSession(connectionString)) {
        try {
          await sendManualSetpoint(connectionString, { x, y, z, r, buttons, ttlMs: Math.min(2000, Math.max(200, durationMs) + 300) });
          void publishCloudRealtime("manual_control", { connectionString, x, y, z, r }).catch(logCloudErr);
          return res.json({ success: true, persistent: true, result: { x, y, z, r, buttons, ttlMs: Math.min(2000, Math.max(200, durationMs) + 300) } });
        } catch (err: any) {
          return res.status(500).json({ success: false, error: err?.message || "Manual control link failed" });
        }
      }

      // RI-S5b: one manual process per exclusive link at a time, newest input wins.
      const outcome = await submitManualOneShot(connectionString, () => deps.runMavlinkVehicleControl([
        "manual",
        "--connection",
        connectionString,
        "--x",
        String(Math.round(x)),
        "--y",
        String(Math.round(y)),
        "--z",
        String(Math.round(z)),
        "--r",
        String(Math.round(r)),
        "--buttons",
        String(Math.round(buttons)),
        "--duration-ms",
        String(Math.round(durationMs)),
        "--timeout",
        "6",
      ]));
      if (outcome.queued) {
        // The link is busy with the previous input; this one runs next if it is still fresh.
        return res.json({ success: true, persistent: false, queued: true });
      }
      const result: any = outcome.result;

      if (!result.ok) return res.status(500).json({ success: false, error: result.error || "Manual control failed" });
      void publishCloudRealtime("manual_control", { connectionString, x, y, z, r }).catch(logCloudErr);
      res.json({ success: true, persistent: false, result: result.data });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || "Manual control failed" });
    }
  });

  app.post("/api/mavlink/swarm/action", async (req, res) => {
    try {
      const connectionStrings = Array.isArray(req.body?.connectionStrings)
        ? req.body.connectionStrings.map((v: any) => String(v || "").trim()).filter(Boolean)
        : [];
      const action = String(req.body?.action || "").trim().toLowerCase();
      const mode = String(req.body?.mode || "").trim().toUpperCase();
      if (!connectionStrings.length) return res.status(400).json({ success: false, error: "connectionStrings are required" });
      if (!["arm", "disarm", "set_mode"].includes(action)) {
        return res.status(400).json({ success: false, error: "action must be arm|disarm|set_mode" });
      }
      if (action === "set_mode" && !mode) {
        return res.status(400).json({ success: false, error: "mode is required for set_mode" });
      }

      deps.pushDebugEvent("info", "mavlink.swarm_action", "Swarm action dispatch requested", {
        action,
        mode: mode || null,
        targetCount: connectionStrings.length,
      });
      const results: Array<{ connectionString: string; success: boolean; ack?: number | null; error?: string }> = [];
      for (const connectionString of connectionStrings) {
        const result = await swarmCommand(connectionString, action, mode);
        if (result.ok) {
          results.push({
            connectionString,
            success: true,
            ack: result.data?.ack ?? null,
          });
        } else {
          results.push({
            connectionString,
            success: false,
            error: result.error || "action failed",
          });
        }
      }

      const successCount = results.filter((r) => r.success).length;
      const payload = {
        success: successCount > 0,
        action,
        mode: mode || null,
        successCount,
        total: results.length,
        results,
      };
      void appendCloudDocument("swarm_actions", payload, { session: requestSession(req) }).catch(logCloudErr);
      void publishCloudRealtime("swarm_action", payload).catch(logCloudErr);
      deps.pushDebugEvent(payload.success ? "success" : "warn", "mavlink.swarm_action", "Swarm action dispatch completed", {
        action,
        mode: mode || null,
        successCount,
        total: results.length,
      });
      res.json(payload);
    } catch (error: any) {
      deps.pushDebugEvent("error", "mavlink.swarm_action", "Swarm action dispatch failed", {
        error: error?.message || String(error),
      });
      res.status(500).json({ success: false, error: error?.message || "Swarm action failed" });
    }
  });

  app.post("/api/mavlink/swarm/formation-plan", async (req, res) => {
    try {
      const count = Math.max(1, Math.min(24, Number(req.body?.count || 1)));
      const formation = String(req.body?.formation || "line").trim().toLowerCase();
      const spacing = Math.max(1, Number(req.body?.spacingMeters || 10));
      const originLat = Number(req.body?.originLat || 0);
      const originLng = Number(req.body?.originLng || 0);
      if (!Number.isFinite(originLat) || !Number.isFinite(originLng)) {
        return res.status(400).json({ success: false, error: "originLat and originLng are required" });
      }
      const metersToLat = (m: number) => m / 111320;
      const metersToLng = (m: number, atLat: number) => m / (111320 * Math.cos((atLat * Math.PI) / 180));
      const slots: Array<{ idx: number; offsetNorthM: number; offsetEastM: number; lat: number; lng: number }> = [];
      for (let i = 0; i < count; i++) {
        let north = 0;
        let east = 0;
        if (formation === "line") {
          east = i * spacing;
        } else if (formation === "column") {
          north = i * spacing;
        } else if (formation === "wedge") {
          if (i === 0) {
            north = 0;
            east = 0;
          } else {
            const rank = Math.ceil(i / 2);
            north = rank * spacing;
            east = (i % 2 === 0 ? -1 : 1) * rank * spacing;
          }
        } else if (formation === "grid") {
          const side = Math.ceil(Math.sqrt(count));
          const row = Math.floor(i / side);
          const col = i % side;
          north = row * spacing;
          east = col * spacing;
        }
        slots.push({
          idx: i + 1,
          offsetNorthM: north,
          offsetEastM: east,
          lat: originLat + metersToLat(north),
          lng: originLng + metersToLng(east, originLat),
        });
      }
      res.json({ success: true, formation, count, spacingMeters: spacing, origin: { lat: originLat, lng: originLng }, slots });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || "Formation planning failed" });
    }
  });

  app.post("/api/mavlink/swarm/sync-action", async (req, res) => {
    try {
      const connectionStrings = Array.isArray(req.body?.connectionStrings)
        ? req.body.connectionStrings.map((v: any) => String(v || "").trim()).filter(Boolean)
        : [];
      const action = String(req.body?.action || "").trim().toLowerCase();
      const mode = String(req.body?.mode || "").trim().toUpperCase();
      const staggerMs = Math.max(0, Number(req.body?.staggerMs || 0));
      if (!connectionStrings.length) return res.status(400).json({ success: false, error: "connectionStrings are required" });
      if (!["arm", "disarm", "set_mode", "reboot"].includes(action)) {
        return res.status(400).json({ success: false, error: "action must be arm|disarm|set_mode|reboot" });
      }
      // Checked here, before any vehicle is contacted, as /swarm/action does.
      if (action === "set_mode" && !mode) {
        return res.status(400).json({ success: false, error: "mode is required for set_mode" });
      }

      deps.pushDebugEvent("info", "mavlink.swarm_sync_action", "Synchronized swarm action dispatch requested", {
        action,
        mode: mode || null,
        targetCount: connectionStrings.length,
        staggerMs,
      });
      const startedAt = Date.now();
      const results: Array<{ connectionString: string; success: boolean; error?: string; delayMs: number }> = [];
      for (let i = 0; i < connectionStrings.length; i++) {
        if (i > 0 && staggerMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, staggerMs));
        }
        const conn = connectionStrings[i];
        const result = await swarmCommand(conn, action, mode);
        results.push({
          connectionString: conn,
          success: result.ok,
          error: result.ok ? undefined : (result.error || "action failed"),
          delayMs: Date.now() - startedAt,
        });
      }
      // A synchronized action succeeded only if every vehicle took it: the panel
      // reports "Sync arm complete" on success, which was shown even when every
      // vehicle had refused.
      const successCount = results.filter((r) => r.success).length;
      const failedCount = results.length - successCount;
      const payload = {
        success: failedCount === 0,
        ...(failedCount > 0 ? { error: `${failedCount} of ${results.length} vehicles did not accept ${action}` } : {}),
        action,
        mode: mode || null,
        staggerMs,
        successCount,
        total: results.length,
        results,
      };
      void appendCloudDocument("swarm_actions", payload, { session: requestSession(req) }).catch(logCloudErr);
      void publishCloudRealtime("swarm_sync_action", payload).catch(logCloudErr);
      deps.pushDebugEvent(payload.success ? "success" : "warn", "mavlink.swarm_sync_action", "Synchronized swarm action dispatch completed", {
        action,
        mode: mode || null,
        staggerMs,
        total: results.length,
        successCount,
      });
      res.json(payload);
    } catch (error: any) {
      deps.pushDebugEvent("error", "mavlink.swarm_sync_action", "Synchronized swarm action dispatch failed", {
        error: error?.message || String(error),
      });
      res.status(500).json({ success: false, error: error?.message || "Swarm sync action failed" });
    }
  });

  app.post("/api/mavlink/swarm/formation-mission", async (req, res) => {
    try {
      const slots = Array.isArray(req.body?.slots) ? req.body.slots : [];
      const altitude = Number(req.body?.altitude || 40);
      const holdSec = Number(req.body?.holdSec || 6);
      const missions = slots
        .map((slot: any, idx: number) => ({
          vehicle: String(slot.vehicle || slot.connectionString || `vehicle-${idx + 1}`),
          connectionString: String(slot.connectionString || "").trim(),
          mission: [
            { order: 1, lat: Number(slot.lat), lng: Number(slot.lng), altitude, action: "takeoff", actionParams: { frame: "relative" } },
            { order: 2, lat: Number(slot.lat), lng: Number(slot.lng), altitude, action: "hover", actionParams: { hoverTime: holdSec, frame: "relative" } },
          ],
        }))
        .filter((m: any) => Number.isFinite(m.mission[0].lat) && Number.isFinite(m.mission[0].lng));
      const payload = { success: true, count: missions.length, missions };
      void appendCloudDocument("swarm_formation_missions", payload, { session: requestSession(req) }).catch(logCloudErr);
      res.json(payload);
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || "Formation mission generation failed" });
    }
  });
}
