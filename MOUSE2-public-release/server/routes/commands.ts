// Routes moved out of server/routes.ts (registerRoutes) by script/extract-routes.ts.
import type { Express } from "express";
import {
appendCloudDocument,logCloudErr,
publishCloudRealtime
} from "../cloudSync";
import {
type ServerSession
} from "../sessionStore";
import { rateLimitMiddleware } from "../rateLimit";
import {
hasServerPermission
} from "../routes/middleware";
import { commandService, COMMAND_LEASE_TTL_MS, getCommandLease } from "./shared";
import type { RouteDeps } from "./deps";
import { parseTerminalCommand, UNSUPPORTED_TERMINAL_COMMAND } from "@shared/terminalCommands";
import type { PermissionId } from "@shared/permissions";

/**
 * A terminal parameter read or write (param show / param set) needs what the
 * parameter panel needs on top of run_terminal: flight_control (every
 * /api/mavlink route) and system_settings (/api/mavlink/params), so the
 * terminal is never a way round the panel's permissions (TERM-PRESETS).
 */
export const TERMINAL_PARAM_PERMISSIONS: PermissionId[] = ["flight_control", "system_settings"];

/** The bridge waits up to 10 s for COMMAND_ACK; a dispatch never gives up sooner than this. */
export const MIN_DISPATCH_TIMEOUT_MS = 12_000;

export function registerCommandRoutes(app: Express, deps: RouteDeps): void {
  const ABORT_MODES = new Set(["RTL", "LAND", "BRAKE", "LOITER", "SMART_RTL"]);
  const abortRecoveryMode = (): string => {
    const m = String(process.env.MOUSE_ABORT_MODE || "LAND").trim().toUpperCase();
    return ABORT_MODES.has(m) ? m : "LAND";
  };

  const resolveUnifiedCommand = (
    rawType: string,
    payload: Record<string, unknown>,
  ): { type: string; payload: Record<string, unknown> } | null => {
    const type = String(rawType || "").trim().toLowerCase();
    if (!type) return null;

    if (type === "terminal" || type === "terminal_command") {
      const parsed = parseTerminalCommand(payload.command);
      return parsed.ok ? { type: parsed.type, payload: parsed.payload } : null;
    }

    // MAV_CMD_MISSION_START (a mode change alone leaves ArduCopter on the ground waiting for throttle).
    if (type === "mission_start") return { type: "mission_start", payload: {} };
    if (type === "mission_stop") return { type: "set_mode", payload: { mode: "LAND" } };
    // RI-S6: "abort" used to send a disarm, which ArduPilot refuses in flight
    // (it would need the force flag, i.e. dropping the aircraft), so abort did
    // nothing in the air. It now switches to a recovery mode: LAND by default
    // (accepted without GPS and flies nowhere), configurable with MOUSE_ABORT_MODE.
    // A disarm is still available as "disarm".
    if (type === "abort") return { type: "set_mode", payload: { mode: abortRecoveryMode() } };
    if (type === "backtrace") return { type: "backtrace", payload };
    // GPS-denied navigation: MAV_CMD_SET_EKF_SOURCE_SET (set validated when executed).
    if (type === "ekf_source_set") return { type: "ekf_source_set", payload: { set: payload.set } };
    if (type === "takeoff") {
      // Passed through unchanged: executeUnifiedCommand refuses a missing-but-given,
      // non-numeric or out-of-range altitude. It used to become a 20 m takeoff.
      return { type: "takeoff", payload: { altitude: payload.altitude ?? payload.targetAltitude ?? 20 } };
    }
    if (type === "rtl") return { type: "set_mode", payload: { mode: "RTL" } };
    if (type === "land") return { type: "set_mode", payload: { mode: "LAND" } };
    if (type === "loiter") return { type: "set_mode", payload: { mode: "LOITER" } };
    if (type === "guided") return { type: "set_mode", payload: { mode: "GUIDED" } };
    if (type === "auto") return { type: "set_mode", payload: { mode: "AUTO" } };
    if (type === "gimbal") {
      const pitch = Number(payload.pitch ?? -45);
      return { type: "gimbal", payload: { pitch: Number.isFinite(pitch) ? pitch : -45, yaw: Number(payload.yaw ?? 0) } };
    }
    if (["arm", "disarm", "reboot", "gripper_open", "gripper_close", "set_mode", "takeoff", "gimbal"].includes(type)) {
      return { type, payload };
    }
    return null;
  };

  app.post("/api/commands/dispatch", rateLimitMiddleware, async (req: any, res) => {
    try {
      const session = req.serverSession as ServerSession | undefined;
      if (!session) {
        return res.status(401).json({ success: false, error: "Authentication required" });
      }

      const rawType = String(req.body?.commandType || req.body?.type || "").trim().toLowerCase();
      const payload = req.body?.payload && typeof req.body.payload === "object" ? req.body.payload : {};
      if (req.body?.command && !payload.command) {
        (payload as any).command = String(req.body.command);
      }
      const terminal = rawType === "terminal" || rawType === "terminal_command" ? parseTerminalCommand(payload.command) : null;
      if (terminal && !terminal.ok) {
        return res.status(400).json({ success: false, error: terminal.error });
      }
      const resolved = resolveUnifiedCommand(rawType, payload);
      if (!resolved) {
        return res.status(400).json({
          success: false,
          error: UNSUPPORTED_TERMINAL_COMMAND,
        });
      }

      // PROD-PERM: both what was asked for (terminal, abort, ...) and what it
      // resolves to. A terminal "arm throttle" needs run_terminal and arm_disarm.
      const requiredPermissions = Array.from(
        new Set([deps.commandPermissionForType(rawType || resolved.type), deps.commandPermissionForType(resolved.type)]),
      ).filter((p) => !(terminal?.ok && terminal.parameter && p === "flight_control"));
      const missingPermission = requiredPermissions.find((p) => !hasServerPermission(session, p));
      if (missingPermission) {
        return res.status(403).json({ success: false, error: `Insufficient permissions for this command: ${missingPermission} required` });
      }
      // A parameter read or write through the terminal needs the parameter panel's permissions too.
      if (terminal?.ok && terminal.parameter) {
        const missing = TERMINAL_PARAM_PERMISSIONS.find((p) => !hasServerPermission(session, p));
        if (missing) {
          return res.status(403).json({ success: false, error: `Insufficient permissions: parameter commands also need ${missing}` });
        }
      }

      const connectionString = String(req.body?.connectionString || payload.connectionString || "").trim();
      if (!connectionString) {
        return res.status(400).json({ success: false, error: "connectionString is required" });
      }

      // The command lease is checked, and taken on success, by the API
      // middleware for every vehicle route (server/commandLease.ts). A read-only
      // terminal command (param show) neither needs nor takes it. A terminal
      // param set is refused while armed and checked by readback where it runs
      // (executeUnifiedCommand, param_set).

      const record = await commandService.dispatchAndWait(
        {
          type: resolved.type,
          payload: {
            ...resolved.payload,
            connectionString,
          },
          // CMD-TIMEOUT: never shorter than the bridge's own 10 s ACK wait (plus
          // margin), or a command the vehicle then carries out is reported timed out.
          timeoutMs: Math.max(MIN_DISPATCH_TIMEOUT_MS, Number(req.body?.timeoutMs) || MIN_DISPATCH_TIMEOUT_MS),
          requestedBy: {
            userId: session.userId,
            role: session.role,
            name: session.name,
          },
        },
        async () =>
          deps.executeUnifiedCommand({
            type: resolved.type,
            payload: resolved.payload,
            connectionString,
          }),
      );

      if (record.status === "acked") {
        void publishCloudRealtime("command_acked", record, { session }).catch(logCloudErr);
      } else {
        void publishCloudRealtime("command_failed", record, { session }).catch(logCloudErr);
      }
      void appendCloudDocument("command_history", record, { session }).catch(logCloudErr);

      return res.json({ success: record.status === "acked", command: record });
    } catch (error: any) {
      return res.status(500).json({ success: false, error: error?.message || "Command dispatch failed" });
    }
  });

  app.get("/api/commands/lease", async (req, res) => {
    const session = (req as any).serverSession as ServerSession | undefined;
    if (!session) return res.status(401).json({ success: false, error: "Authentication required" });
    const connectionString = String(req.query?.connectionString || "").trim();
    if (!connectionString) return res.json({ lease: null, currentUserId: session.userId });
    const lease = getCommandLease(connectionString);
    return res.json({
      lease: lease ? { heldBy: lease.userName || lease.userId, acquiredAt: lease.acquiredAt, expiresInMs: Math.max(0, COMMAND_LEASE_TTL_MS - (Date.now() - lease.acquiredAt)) } : null,
      currentUserId: session.userId,
      hasLease: lease?.userId === session.userId,
    });
  });

  app.get("/api/commands", async (req, res) => {
    const session = (req as any).serverSession as ServerSession | undefined;
    if (!session) return res.status(401).json({ success: false, error: "Authentication required" });
    const canRead =
      hasServerPermission(session, "flight_control") ||
      hasServerPermission(session, "run_terminal") ||
      hasServerPermission(session, "arm_disarm");
    if (!canRead) return res.status(403).json({ success: false, error: "Insufficient permissions" });
    const limit = Math.max(1, Math.min(500, Number(req.query.limit || 100)));
    return res.json({ success: true, commands: commandService.list(limit) });
  });

  app.get("/api/commands/:id", async (req, res) => {
    const session = (req as any).serverSession as ServerSession | undefined;
    if (!session) return res.status(401).json({ success: false, error: "Authentication required" });
    const canRead =
      hasServerPermission(session, "flight_control") ||
      hasServerPermission(session, "run_terminal") ||
      hasServerPermission(session, "arm_disarm");
    if (!canRead) return res.status(403).json({ success: false, error: "Insufficient permissions" });
    const command = commandService.get(String(req.params.id || "").trim());
    if (!command) return res.status(404).json({ success: false, error: "Command not found" });
    return res.json({ success: true, command });
  });
}
