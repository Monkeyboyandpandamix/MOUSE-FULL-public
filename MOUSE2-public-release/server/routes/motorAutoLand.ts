// Critical-motor auto-LAND (owner decision 2026-12-08): status and the pilot's
// cancel. The countdown and the LAND itself run in the server
// (server/services/motorAutoLand.ts), so they work with no browser open.
import type { Express } from "express";
import { storage } from "../storage";
import type { ServerSession } from "../sessionStore";
import {
  MotorAutoLandError,
  cancelMotorAutoLand,
  motorAutoLandLeaseTarget,
  motorAutoLandStatus,
  setMotorAutoLandAudit,
} from "../services/motorAutoLand";
import { COMMAND_LEASE_TTL_MS, getCommandLease } from "./shared";
import type { RouteDeps } from "./deps";

export function registerMotorAutoLandRoutes(app: Express, deps: RouteDeps): void {
  setMotorAutoLandAudit((level, source, message, details) => deps.pushDebugEvent(level, source, message, details));

  app.get("/api/motor-autoland/status", (req, res) => {
    const droneId = typeof req.query.droneId === "string" ? req.query.droneId : undefined;
    res.json({ success: true, autoland: motorAutoLandStatus(droneId) });
  });

  // flight_control (middleware.ts) and the command lease (commandLease.ts: the
  // middleware checks it on the drone's command link and takes it on success).
  app.post("/api/motor-autoland/:droneId/cancel", async (req: any, res) => {
    const session = req.serverSession as ServerSession | undefined;
    if (!session) return res.status(401).json({ success: false, error: "Authentication required" });
    const droneId = String(req.params.droneId || "").trim();
    if (!droneId || droneId.length > 128) return res.status(400).json({ success: false, error: "droneId is required" });
    // The middleware found the lease target from the countdown. If the drone's
    // link was not resolved yet, look it up here: another user's lease still wins.
    if (!motorAutoLandLeaseTarget(droneId)) {
      try {
        const drone: any = await storage.getDrone(droneId);
        const conn = String(drone?.connectionString || drone?.connection || "").trim();
        const lease = conn ? getCommandLease(conn) : null;
        if (lease && lease.userId !== session.userId) {
          const secs = Math.ceil((COMMAND_LEASE_TTL_MS - (Date.now() - lease.acquiredAt)) / 1000);
          return res.status(409).json({
            success: false,
            error: `Drone controlled by ${lease.userName || lease.userId}. Command lease expires in ${secs}s.`,
            lease: { heldBy: lease.userName || lease.userId },
          });
        }
      } catch {
        /* no drone record: the cancel below decides */
      }
    }
    try {
      const status = cancelMotorAutoLand(droneId, { userId: session.userId, name: session.name });
      res.json({ success: true, autoland: status });
    } catch (err: any) {
      if (err instanceof MotorAutoLandError) return res.status(err.status).json({ success: false, error: err.message });
      res.status(500).json({ success: false, error: err?.message || "cancel failed" });
    }
  });
}
