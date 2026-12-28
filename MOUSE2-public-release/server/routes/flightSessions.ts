// Routes moved out of server/routes.ts (registerRoutes) by script/extract-routes.ts.
import type { Express } from "express";
import { storage } from "../storage";
import {
updateFlightSessionSchema, type InsertFlightSession,
} from "@shared/schema";
import { ZodError } from "zod";
import { fromError } from "zod-validation-error";
import { syncDataToSheets } from "../googleSheets";
import {
deleteCloudDocument,logCloudErr,syncCloudDocument
} from "../cloudSync";
import {
requestSession
} from "../routes/middleware";
import type { RouteDeps } from "./deps";

export function registerFlightSessionRoutes(app: Express, deps: RouteDeps): void {
  // Flight Session Management - Auto-start recording on takeoff
  app.post("/api/flight-sessions/start", async (req, res) => {
    try {
      const { missionId, droneId } = req.body;
      
      // Check if there's already an active session for this drone
      const existingSession = await storage.getActiveFlightSession(droneId);
      if (existingSession) {
        return res.json({ success: true, session: existingSession, message: "Session already active" });
      }

      const session = await storage.createFlightSession({
        droneId: droneId || null,
        missionId: missionId || null,
        startTime: new Date().toISOString(),
        status: "active",
        totalFlightTime: null,
        maxAltitude: null,
        totalDistance: null,
        videoFilePath: null,
        logFilePath: null,
        model3dFilePath: null,
      });

      deps.broadcast("flight_session_started", session);
      void syncCloudDocument("flight_sessions", session.id, session, { session: requestSession(req) }).catch(logCloudErr);
      console.log(`[FLIGHT] Session ${session.id} started for drone ${droneId}`);
      res.json({ success: true, session });
    } catch (error) {
      console.error("Failed to start flight session:", error);
      res.status(500).json({ error: "Failed to start flight session" });
    }
  });

  app.post("/api/flight-sessions/end", async (req, res) => {
    try {
      const { sessionId, droneId, maxAltitude, totalDistance, totalFlightTime } = req.body;
      
      let session;
      if (sessionId) {
        session = await storage.endFlightSession(sessionId, { maxAltitude, totalDistance, totalFlightTime });
      } else if (droneId) {
        const activeSession = await storage.getActiveFlightSession(droneId);
        if (activeSession) {
          session = await storage.endFlightSession(activeSession.id, { maxAltitude, totalDistance, totalFlightTime });
        }
      }

      if (!session) {
        return res.status(404).json({ error: "No active session found" });
      }

      // Trigger Google sync after flight ends
      try {
        const flightLogs = await storage.getFlightLogsBySession(session.id);
        const allSessions = await storage.getAllFlightSessions();
        await syncDataToSheets({
          flightSessions: allSessions,
          flightLogs: flightLogs.slice(-1000), // Last 1000 logs from this session
        });
        console.log(`[FLIGHT] Session ${session.id} synced to Google Sheets`);
      } catch (syncError) {
        console.error("Failed to sync to Google:", syncError);
      }

      deps.broadcast("flight_session_ended", session);
      void syncCloudDocument("flight_sessions", session.id, session, { session: requestSession(req) }).catch(logCloudErr);
      console.log(`[FLIGHT] Session ${session.id} ended`);
      res.json({ success: true, session });
    } catch (error) {
      console.error("Failed to end flight session:", error);
      res.status(500).json({ error: "Failed to end flight session" });
    }
  });

  app.get("/api/flight-sessions", async (req, res) => {
    try {
      const sessions = await storage.getAllFlightSessions();
      res.json(sessions);
    } catch (error) {
      res.status(500).json({ error: "Failed to get flight sessions" });
    }
  });

  app.get("/api/flight-sessions/active", async (req, res) => {
    try {
      const droneId = req.query.droneId as string | undefined;
      const session = await storage.getActiveFlightSession(droneId);
      res.json({ session: session || null });
    } catch (error) {
      res.status(500).json({ error: "Failed to get active session" });
    }
  });

  app.get("/api/flight-sessions/:id", async (req, res) => {
    try {
      const session = await storage.getFlightSession(req.params.id);
      if (!session) {
        return res.status(404).json({ error: "Session not found" });
      }
      res.json(session);
    } catch (error) {
      res.status(500).json({ error: "Failed to get session" });
    }
  });

  app.patch("/api/flight-sessions/:id", async (req, res) => {
    try {
      const updates = updateFlightSessionSchema.parse(req.body ?? {}) as Partial<InsertFlightSession>;
      const session = await storage.updateFlightSession(req.params.id, updates);
      if (!session) {
        return res.status(404).json({ error: "Session not found" });
      }
      deps.broadcast("flight_session_updated", session);
      void syncCloudDocument("flight_sessions", session.id, session, { session: requestSession(req) }).catch(logCloudErr);
      res.json(session);
    } catch (error) {
      if (error instanceof ZodError) {
        return res.status(400).json({ error: fromError(error).message });
      }
      res.status(500).json({ error: "Failed to update session" });
    }
  });

  app.get("/api/flight-sessions/:id/logs", async (req, res) => {
    try {
      const logs = await storage.getFlightLogsBySession(req.params.id);
      res.json(logs);
    } catch (error) {
      res.status(500).json({ error: "Failed to get session logs" });
    }
  });

  app.delete("/api/flight-sessions/:id", async (req, res) => {
    try {
      await storage.deleteFlightSession(req.params.id);
      void deleteCloudDocument("flight_sessions", req.params.id).catch(logCloudErr);
      res.json({ success: true });
    } catch (error) {
      res.status(500).json({ error: "Failed to delete session" });
    }
  });
}
