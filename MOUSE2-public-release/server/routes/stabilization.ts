// Routes moved out of server/routes.ts (registerRoutes) by script/extract-routes.ts.
import type { Express } from "express";
import { experimentalActuationAllowed } from "../actuationInterlock";
import { rateLimitMiddleware } from "../rateLimit";
import { storage } from "../storage";
import type { ServerSession } from "../sessionStore";
import { checkStreamLink, TelemetryStreamError } from "../services/telemetryStream";
import {
  SupervisorError,
  listSupervisorSessions,
  parseSupervisorStart,
  startSupervisor,
  stopSupervisor,
} from "../services/stabilizationSupervisor";
import { COMMAND_LEASE_TTL_MS, acquireCommandLease, getCommandLease } from "./shared";
import { flightDynamicsEngine } from "../flightDynamics";
import type { RouteDeps } from "./deps";

export function registerStabilizationRoutes(app: Express, deps: RouteDeps): void {
  app.get("/api/stabilization/frame-geometries", async (_req, res) => {
    const { FRAME_GEOMETRIES } = await import("../flightDynamics");
    res.json({ success: true, geometries: FRAME_GEOMETRIES });
  });

  app.get("/api/stabilization/status", async (_req, res) => {
    try {
      res.json({ success: true, ...flightDynamicsEngine.getStatus() });
    } catch (error) {
      res.status(500).json({ error: "Failed to get stabilization status" });
    }
  });

  app.post("/api/stabilization/sensors", async (req, res) => {
    try {
      const { sensors, dt } = req.body;
      flightDynamicsEngine.updateSensors(sensors || {}, dt == null ? 0.05 : Number(dt));
      res.json({ success: true });
    } catch (error) {
      if (error instanceof RangeError) return res.status(400).json({ error: error.message });
      res.status(500).json({ error: "Failed to update sensors" });
    }
  });

  app.post("/api/stabilization/environment", async (req, res) => {
    try {
      flightDynamicsEngine.updateEnvironment(req.body);
      res.json({ success: true });
    } catch (error) {
      if (error instanceof RangeError) return res.status(400).json({ error: error.message });
      res.status(500).json({ error: "Failed to update environment" });
    }
  });

  app.post("/api/stabilization/payload", async (req, res) => {
    try {
      flightDynamicsEngine.updatePayload(req.body);
      res.json({ success: true });
    } catch (error) {
      if (error instanceof RangeError) return res.status(400).json({ error: error.message });
      res.status(500).json({ error: "Failed to update payload" });
    }
  });

  // STAB-1 redesign: the MANUAL_CONTROL stick-correction route
  // (/api/stabilization/actuate) is gone. The wind-envelope supervisor works
  // through the flight controller's own modes instead (GUIDED hold-point
  // targets a step lower, LAND at the floor); see
  // scripts/stabilization_supervisor.py and tests/sitl/test_sitl_stabilization.py.
  app.get("/api/stabilization/supervisor/status", (_req, res) => {
    res.json({ success: true, sessions: listSupervisorSessions() });
  });

  app.post("/api/stabilization/supervisor/start", rateLimitMiddleware, async (req: any, res) => {
    try {
      const session = req.serverSession as ServerSession | undefined;
      if (!session) return res.status(401).json({ success: false, error: "Authentication required" });
      const body = parseSupervisorStart(req.body);
      if (body.act) {
        // Sending mode changes / GUIDED targets is actuation: same interlock as before.
        const interlock = experimentalActuationAllowed(body.connectionString);
        if (!interlock.allowed) {
          deps.pushDebugEvent("warn", "stabilization.supervisor", "Supervisor actuation refused by interlock", {});
          return res.status(403).json({ success: false, interlocked: true, error: interlock.reason });
        }
        const lease = getCommandLease(body.connectionString);
        if (lease && lease.userId !== session.userId) {
          return res.status(409).json({
            success: false,
            error: `Drone controlled by ${lease.userName || lease.userId}. Command lease expires in ${Math.ceil(
              (COMMAND_LEASE_TTL_MS - (Date.now() - lease.acquiredAt)) / 1000,
            )}s.`,
            lease: { heldBy: lease.userName || lease.userId },
          });
        }
      }
      if (body.droneId) {
        const drone: any = await storage.getDrone(body.droneId);
        if (!drone) return res.status(404).json({ success: false, error: "Drone not found" });
        // The supervisor holds its link open: it must not be the drone's exclusive command link.
        checkStreamLink(body.connectionString, drone.connectionString);
      }
      const status = startSupervisor({ req: body, user: { userId: session.userId, name: session.name }, broadcast: deps.broadcast });
      if (body.act) acquireCommandLease(body.connectionString, session.userId, session.name || session.userId);
      deps.pushDebugEvent("info", "stabilization.supervisor", "Wind-envelope supervisor started", {
        userId: session.userId,
        act: body.act,
        floorAltM: body.floorAltM,
      });
      res.json({ success: true, session: status });
    } catch (err: any) {
      if (err instanceof SupervisorError) return res.status(err.status).json({ success: false, error: err.message });
      if (err instanceof TelemetryStreamError) return res.status(400).json({ success: false, error: err.message });
      res.status(500).json({ success: false, error: "Failed to start the supervisor" });
    }
  });

  // Stopping is always allowed (flight_control): it only ends supervision.
  app.post("/api/stabilization/supervisor/stop", async (req: any, res) => {
    const conn = String(req.body?.connectionString || "").trim();
    if (!conn) return res.status(400).json({ success: false, error: "connectionString is required" });
    const stopped = stopSupervisor(conn);
    deps.pushDebugEvent("info", "stabilization.supervisor", "Wind-envelope supervisor stop requested", { stopped });
    res.json({ success: true, stopped });
  });

  app.post("/api/stabilization/compute", async (req, res) => {
    try {
      const { targetAltitude, targetAttitude, cameraFeatures } = req.body;
      const result = flightDynamicsEngine.computeStabilization(
        targetAltitude ?? 20,
        targetAttitude ?? { roll: 0, pitch: 0, yaw: 0 },
        cameraFeatures
      );
      res.json({ success: true, result });
    } catch (error) {
      res.status(500).json({ error: "Failed to compute stabilization" });
    }
  });

  app.post("/api/stabilization/motors", async (req, res) => {
    try {
      const { rpms } = req.body;
      if (Array.isArray(rpms)) {
        flightDynamicsEngine.updateMotorRpms(rpms);
      }
      res.json({ success: true });
    } catch (error) {
      if (error instanceof RangeError) return res.status(400).json({ error: error.message });
      res.status(500).json({ error: "Failed to update motor RPMs" });
    }
  });

  app.get("/api/stabilization/params", async (_req, res) => {
    try {
      res.json({ success: true, params: flightDynamicsEngine.getQuadParams() });
    } catch (error) {
      res.status(500).json({ error: "Failed to get quad params" });
    }
  });

  app.post("/api/stabilization/params", async (req, res) => {
    try {
      flightDynamicsEngine.setQuadParams(req.body);
      res.json({ success: true, params: flightDynamicsEngine.getQuadParams() });
    } catch (error) {
      if (error instanceof RangeError) return res.status(400).json({ error: error.message });
      res.status(500).json({ error: "Failed to update quad params" });
    }
  });
}
