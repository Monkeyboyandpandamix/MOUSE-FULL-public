// Routes moved out of server/routes.ts (registerRoutes) by script/extract-routes.ts.
import type { Express } from "express";
import { storage } from "../storage";
import { safeSpawn as spawn } from "../bridge";
import { existsSync } from "fs";
import path from "path";
import {
insertFlightLogSchema,
insertSensorDataSchema,
insertMotorTelemetrySchema
} from "@shared/schema";
import { ZodError } from "zod";
import {
appendCloudDocument,logCloudErr
} from "../cloudSync";
import { enforceGeofence,fenceAltitudeFromLog } from "../services/geofenceEnforcer.js";
import {
startTelemetryStream,
stopTelemetryStream,telemetryStreamStatus,TelemetryStreamError
} from "../services/telemetryStream.js";
import {
requestSession,hasServerPermission
} from "../routes/middleware";
import { PYTHON_EXEC, SCRIPTS_DIR } from "./shared";
import type { RouteDeps } from "./deps";

// ?limit= for the "recent" lists: an integer from 1 to 1000. Before, a negative
// value reached storage's slice(-limit) and returned nearly the whole store.
function queryLimit(raw: unknown, fallback: number, max = 1000): number {
  const n = Math.trunc(Number(raw));
  return Number.isFinite(n) && n >= 1 ? Math.min(n, max) : fallback;
}

export function registerTelemetryDataRoutes(app: Express, deps: RouteDeps): void {
  // Flight Logs API
  app.post("/api/flight-logs", async (req, res) => {
    try {
      const validated = insertFlightLogSchema.parse(req.body);
      const log = await storage.createFlightLog(validated);
      deps.broadcast("telemetry", log);
      // Server-side geofence enforcement: evaluate position vs configured
      // zones for this drone; on breach, dispatch RTL/land via MAVLink and
      // emit `geofence_breach` over WS. Flight-control dispatch is gated on
      // the requesting session having the `flight_control` permission so an
      // unauthenticated browser cannot trigger MAVLink commands by POSTing
      // crafted telemetry — it can only ever produce an advisory broadcast.
      if (log.droneId && Number.isFinite(log.latitude) && Number.isFinite(log.longitude)) {
        const session = requestSession(req);
        const canDispatchActions = hasServerPermission(session, "flight_control");
        void enforceGeofence({
          droneId: log.droneId,
          position: {
            lat: Number(log.latitude),
            lng: Number(log.longitude),
            altitude: fenceAltitudeFromLog(log),
          },
          broadcast: deps.broadcast,
          canDispatchActions,
        }).catch((err) => console.warn("[geofence] enforce error:", err?.message));
      }
      void appendCloudDocument("flight_logs", log, { session: requestSession(req) }).catch(logCloudErr);
      res.json(log);
    } catch (error) {
      if (error instanceof ZodError) {
        res.status(400).json({ error: error.issues });
      } else {
        res.status(500).json({ error: "Failed to create flight log" });
      }
    }
  });

  app.get("/api/flight-logs/recent", async (req, res) => {
    try {
      const limit = queryLimit(req.query.limit, 100);
      const logs = await storage.getRecentFlightLogs(limit);
      res.json(logs);
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch flight logs" });
    }
  });

  app.delete("/api/flight-logs/:id", async (req, res) => {
    try {
      await storage.deleteFlightLog(req.params.id);
      res.json({ success: true });
    } catch (error) {
      res.status(500).json({ error: "Failed to delete flight log" });
    }
  });

  // Motor Telemetry API
  app.post("/api/motor-telemetry", async (req, res) => {
    try {
      const validated = insertMotorTelemetrySchema.parse(req.body);
      const telemetry = await storage.createMotorTelemetry(validated);
      deps.broadcast("motor_telemetry", telemetry);
      void appendCloudDocument("motor_telemetry", telemetry, { session: requestSession(req) }).catch(logCloudErr);
      res.json(telemetry);
    } catch (error) {
      if (error instanceof ZodError) {
        res.status(400).json({ error: error.issues });
      } else {
        res.status(500).json({ error: "Failed to create motor telemetry" });
      }
    }
  });

  app.get("/api/motor-telemetry/recent", async (req, res) => {
    try {
      const limit = queryLimit(req.query.limit, 50);
      const telemetry = await storage.getRecentMotorTelemetry(limit);
      res.json(telemetry);
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch motor telemetry" });
    }
  });

  // Sensor Data API
  app.post("/api/sensor-data", async (req, res) => {
    try {
      const validated = insertSensorDataSchema.parse(req.body);
      const data = await storage.createSensorData(validated);
      deps.broadcast("sensor_data", data);
      void appendCloudDocument("sensor_data", data, { session: requestSession(req) }).catch(logCloudErr);
      res.json(data);
    } catch (error) {
      if (error instanceof ZodError) {
        res.status(400).json({ error: error.issues });
      } else {
        res.status(500).json({ error: "Failed to create sensor data" });
      }
    }
  });

  app.get("/api/sensor-data/:sensorType", async (req, res) => {
    try {
      const limit = queryLimit(req.query.limit, 50);
      const data = await storage.getRecentSensorData(req.params.sensorType, limit);
      res.json(data);
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch sensor data" });
    }
  });

  // Endpoint to record flight telemetry (called when drone is armed)
  app.post("/api/telemetry/record", async (req, res) => {
    try {
      // Same rules as POST /api/flight-logs (it used to store and broadcast the
      // body's fields without any check).
      const flightLog = await storage.createFlightLog(insertFlightLogSchema.parse(req.body ?? {}));
      deps.broadcast("telemetry_recorded", flightLog);
      void appendCloudDocument("flight_logs", flightLog, { session: requestSession(req) }).catch(logCloudErr);
      res.json({ success: true, flightLog });
    } catch (error) {
      if (error instanceof ZodError) return res.status(400).json({ error: error.issues });
      res.status(500).json({ error: "Failed to record telemetry" });
    }
  });

  // Debug endpoint to test Python execution
  app.get("/api/bme688/debug", async (req, res) => {
    // It reports the server's interpreter, script paths, cwd and PATH: admin
    // diagnostics, not telemetry (/api/bme688 itself only needs view_telemetry).
    if (!hasServerPermission(requestSession(req), "system_settings")) {
      return res.status(403).json({ error: "Insufficient permissions: system_settings required" });
    }
    const scriptPath = path.join(SCRIPTS_DIR, 'bme688_monitor.py');
    const pythonExec = PYTHON_EXEC;
    
    const python = spawn(pythonExec, [scriptPath, 'status', '--json']);
    let output = '';
    let errorOutput = '';
    
    python.stdout.on('data', (data: Buffer) => { output += data.toString(); });
    python.stderr.on('data', (data: Buffer) => { errorOutput += data.toString(); });
    
    // "error" (program could not start) is followed by "close": answer once,
    // or the second res.json throws ERR_HTTP_HEADERS_SENT and the server exits.
    let responded = false;
    python.on('close', (code: number) => {
      if (responded) return;
      responded = true;
      res.json({
        pythonExec,
        scriptPath,
        scriptExists: existsSync(scriptPath),
        scriptsDir: SCRIPTS_DIR,
        cwd: process.cwd(),
        exitCode: code,
        stdout: output,
        stderr: errorOutput,
        env: {
          DEVICE_ROLE: process.env.DEVICE_ROLE,
          PATH: process.env.PATH?.substring(0, 200)
        }
      });
    });
    
    python.on('error', (err) => {
      if (responded) return;
      responded = true;
      res.json({ error: String(err), pythonExec, scriptPath });
    });
  });

  // BME688 Environmental Sensor endpoints
  app.get("/api/bme688/read", async (req, res) => {
    try {
      const isRaspberryPi = process.env.DEVICE_ROLE === 'ONBOARD' || 
                           existsSync('/sys/firmware/devicetree/base/model');
      
      // Helper to return simulated data
      const returnSimulated = () => {
        const temp = 68 + (Math.random() * 10 - 5);
        const humidity = 45 + (Math.random() * 20 - 10);
        const pressure = 1013.25 + (Math.random() * 10 - 5);
        const iaq = Math.floor(50 + Math.random() * 100);
        return res.json({
          success: true,
          simulated: true,
          timestamp: new Date().toISOString(),
          temperature_f: Math.round(temp * 10) / 10,
          temperature_c: Math.round((temp - 32) * 5/9 * 10) / 10,
          humidity: Math.round(humidity * 10) / 10,
          pressure: Math.round(pressure * 100) / 100,
          altitude: Math.round((1013.25 - pressure) * 8.43 * 10) / 10,
          gas_resistance: 50000 + Math.random() * 100000,
          iaq_score: iaq,
          iaq_level: iaq < 50 ? 'Excellent' : iaq < 100 ? 'Good' : iaq < 150 ? 'Moderate' : 'Poor',
          voc_level: Math.round(Math.random() * 500) / 1000,
          vsc_level: Math.round(Math.random() * 100) / 1000,
          co2_level: 400 + Math.floor(Math.random() * 200),
          h2_level: Math.round(Math.random() * 50) / 100,
          co_level: Math.round(Math.random() * 10) / 100,
          ethanol_level: Math.round(Math.random() * 100) / 1000,
          health_risk_level: 'SIMULATED',
          health_risk_description: 'Simulated data - not a real sensor reading'
        });
      };
      
      // For non-Pi environments: in production, return unavailable; otherwise simulated for dev
      if (!isRaspberryPi) {
        if (process.env.NODE_ENV === "production") {
          return res.status(503).json({
            success: false,
            error: "BME688 unavailable when not running on onboard Raspberry Pi hardware",
            simulated: false,
            sensorAvailable: false,
          });
        }
        return returnSimulated();
      }
      
      // On Pi, call the Python script
      const args = [path.join(SCRIPTS_DIR, 'bme688_monitor.py'), 'read', '--json'];
      
      const python = spawn(PYTHON_EXEC, args);
      let output = '';
      let errorOutput = '';
      let responded = false;
      
      python.stdout.on('data', (data: Buffer) => {
        output += data.toString();
      });
      
      python.stderr.on('data', (data: Buffer) => {
        errorOutput += data.toString();
      });
      
      python.on('error', (err) => {
        if (!responded) {
          responded = true;
          return res.status(500).json({
            error: "BME688 script failed",
            details: String(err),
            simulated: false,
          });
        }
      });
      
      python.on('close', (code: number) => {
        if (responded) return;
        responded = true;
        
        if (code !== 0) {
          return res.status(500).json({ 
            error: "BME688 read failed", 
            details: errorOutput || output,
            code 
          });
        }
        
        try {
          const result = JSON.parse(output);
          res.json(result);
        } catch (e) {
          res.status(500).json({ error: "Invalid sensor response" });
        }
      });
      
    } catch (error) {
      res.status(500).json({ error: "BME688 read error", details: String(error) });
    }
  });

  app.get("/api/bme688/status", async (req, res) => {
    try {
      const isRaspberryPi = process.env.DEVICE_ROLE === 'ONBOARD' || 
                           existsSync('/sys/firmware/devicetree/base/model');
      
      // For non-Pi environments: in production return unavailable; otherwise dev message
      if (!isRaspberryPi) {
        if (process.env.NODE_ENV === "production") {
          return res.status(503).json({
            success: false,
            sensorAvailable: false,
            platform: "other",
            message: "BME688 unavailable when not on onboard hardware",
          });
        }
        return res.json({
          success: true,
          sensorAvailable: false,
          platform: "other",
          message: "BME688 sensor simulated (not on Raspberry Pi)",
        });
      }
      
      const python = spawn(PYTHON_EXEC, [path.join(SCRIPTS_DIR, 'bme688_monitor.py'), 'status']);
      let output = '';
      let responded = false;
      
      python.stdout.on('data', (data: Buffer) => {
        output += data.toString();
      });
      
      python.on('error', (err) => {
        if (!responded) {
          responded = true;
          res.json({
            success: true,
            sensorAvailable: false,
            platform: 'raspberry_pi',
            message: 'Failed to check sensor status'
          });
        }
      });
      
      python.on('close', (code: number) => {
        if (responded) return;
        responded = true;
        
        try {
          const result = JSON.parse(output);
          result.platform = 'raspberry_pi';
          res.json(result);
        } catch (e) {
          res.json({
            success: true,
            sensorAvailable: false,
            platform: 'raspberry_pi',
            message: 'BME688 sensor status check failed'
          });
        }
      });
      
    } catch (error) {
      res.status(500).json({ error: "Status check failed" });
    }
  });

  // RI-GEO-FEED: server-side telemetry streams (live telemetry + geofence
  // enforcement without an external flight-log poster).
  app.get("/api/telemetry/streams", (_req, res) => {
    res.json({ success: true, streams: telemetryStreamStatus() });
  });

  app.post("/api/telemetry/streams", async (req: any, res) => {
    try {
      const droneId = String(req.body?.droneId || "").trim();
      const connectionString = String(req.body?.connectionString || "").trim();
      if (!droneId || !connectionString) {
        return res.status(400).json({ success: false, error: "droneId and connectionString are required" });
      }
      const drone = await storage.getDrone(droneId);
      if (!drone) return res.status(404).json({ success: false, error: "Drone not found" });
      const status = startTelemetryStream({
        droneId,
        connectionString,
        commandConnectionString: (drone as any).connectionString,
        broadcast: deps.broadcast,
      });
      deps.pushDebugEvent("info", "telemetry.stream", "Telemetry stream started", { droneId, connectionString: status.connectionString });
      res.json({ success: true, stream: status });
    } catch (error: any) {
      if (error instanceof TelemetryStreamError) return res.status(400).json({ success: false, error: error.message });
      res.status(500).json({ success: false, error: error?.message || "Failed to start telemetry stream" });
    }
  });

  app.delete("/api/telemetry/streams/:droneId", (req, res) => {
    const stopped = stopTelemetryStream(String(req.params.droneId || ""));
    res.json({ success: true, stopped });
  });
}
