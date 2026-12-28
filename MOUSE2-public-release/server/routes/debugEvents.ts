// Routes moved out of server/routes.ts (registerRoutes) by script/extract-routes.ts.
import type { Express } from "express";
import {
cloudSyncEnabled
} from "../cloudSync";
import {
getSessionMap
} from "../sessionStore";
import {
requestSession
} from "../routes/middleware";
import {
  serialPassthroughState,
  rtkNtripState,
  gpsInjectState,
  firmwareState,
  calibrationState,
} from "./shared";
import type { RouteDeps } from "./deps";

export function registerDebugEventRoutes(app: Express, deps: RouteDeps): void {
  app.get("/api/debug/events", (req, res) => {
    const limit = Math.max(1, Math.min(500, Number(req.query.limit || 200)));
    const source = String(req.query.source || "").trim().toLowerCase();
    const level = String(req.query.level || "").trim().toLowerCase();

    const filtered = deps.debugEvents.filter((event) => {
      if (source && !event.source.toLowerCase().includes(source)) return false;
      if (level && event.level.toLowerCase() !== level) return false;
      return true;
    });
    const events = filtered.slice(-limit).reverse();
    res.json({
      success: true,
      total: filtered.length,
      returned: events.length,
      events,
    });
  });

  app.post("/api/debug/events/clear", (req, res) => {
    const session = requestSession(req);
    if (session && String(session.role || "").toLowerCase() !== "admin") {
      return res.status(403).json({ success: false, error: "Admin permissions required to clear debug events" });
    }
    const cleared = deps.debugEvents.length;
    deps.debugEvents.length = 0;
    deps.pushDebugEvent("warn", "debug.events", "Debug event history cleared", {
      cleared,
      actor: session?.name || session?.userId || "preview",
    });
    res.json({ success: true, cleared });
  });

  app.get("/api/debug/system", async (req, res) => {
    try {
      const forceProbe = ["1", "true", "yes"].includes(String(req.query.probe || "").toLowerCase());
      const effective = await deps.getEffectiveCloudConfig();
      if (forceProbe || !deps.lastCloudHealthProbe) {
        const probe = await deps.runCloudHealthProbe();
        deps.lastCloudHealthProbe = probe;
        deps.lastCloudHealthProbeAt = probe.checkedAt;
        deps.pushDebugEvent(
          probe.success ? "success" : (probe.degraded ? "warn" : "error"),
          "debug.system",
          probe.success ? "System debug probe passed" : "System debug probe failed",
          probe,
        );
      }

      const levelCounts = deps.debugEvents.reduce<Record<string, number>>((acc, evt) => {
        acc[evt.level] = (acc[evt.level] || 0) + 1;
        return acc;
      }, {});
      const commandSources = [
        "mavlink.command",
        "mavlink.vehicle_action",
        "mavlink.swarm_action",
        "mavlink.swarm_sync_action",
      ];
      const commandEvents = deps.debugEvents.filter((evt) => commandSources.includes(evt.source));
      const latestCommandEvent = commandEvents.length ? commandEvents[commandEvents.length - 1] : null;
      const mem = process.memoryUsage();

      res.json({
        success: true,
        now: new Date().toISOString(),
        cloud: {
          enabled: cloudSyncEnabled(),
          projectId: effective.projectId || null,
          databaseUrl: effective.databaseURL || null,
          storageBucket: effective.storageBucket || null,
          source: effective.source,
          probe: deps.lastCloudHealthProbe,
          lastProbeAt: deps.lastCloudHealthProbeAt,
        },
        runtime: {
          uptimeSec: Math.round(process.uptime()),
          pid: process.pid,
          nodeVersion: process.version,
          platform: `${process.platform}/${process.arch}`,
          wsClients: deps.clients.size,
          activeUserSessions: getSessionMap().size,
          memory: {
            rss: mem.rss,
            heapTotal: mem.heapTotal,
            heapUsed: mem.heapUsed,
            external: mem.external,
          },
          services: {
            serialPassthrough: serialPassthroughState,
            rtkNtrip: rtkNtripState,
            gpsInject: gpsInjectState,
            firmware: firmwareState,
            calibration: calibrationState,
          },
          api: {
            lastError: deps.lastApiError,
            lastSlowRequest: deps.lastSlowApi,
          },
        },
        debug: {
          totalEvents: deps.debugEvents.length,
          levelCounts,
          latestEvent: deps.debugEvents.length ? deps.debugEvents[deps.debugEvents.length - 1] : null,
        },
        commandDispatch: {
          totalEvents: commandEvents.length,
          lastEvent: latestCommandEvent,
        },
      });
    } catch (error: any) {
      deps.pushDebugEvent("error", "debug.system", "System debug probe failed", {
        error: error?.message || "System debug probe failed",
      });
      res.status(500).json({ success: false, error: error?.message || "System debug probe failed" });
    }
  });

  app.post("/api/debug/system/probe", async (_req, res) => {
    try {
      const probe = await deps.runCloudHealthProbe();
      deps.lastCloudHealthProbe = probe;
      deps.lastCloudHealthProbeAt = probe.checkedAt;
      deps.pushDebugEvent(
        probe.success ? "success" : (probe.degraded ? "warn" : "error"),
        "debug.system",
        probe.success ? "Manual system debug probe passed" : "Manual system debug probe failed",
        probe,
      );
      res.json({ success: true, probe });
    } catch (error: any) {
      deps.pushDebugEvent("error", "debug.system", "Manual system debug probe failed", {
        error: error?.message || "System debug probe failed",
      });
      res.status(500).json({ success: false, error: error?.message || "System debug probe failed" });
    }
  });
}
