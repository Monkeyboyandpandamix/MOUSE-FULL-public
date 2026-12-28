// Operations records API (customers, fleet aircraft, pilots, batteries,
// maintenance) and the optional AI operations brief. Business records only:
// nothing here commands a vehicle.
//
// Permissions (server/routes/middleware.ts): reading needs Flight Recorder
// access (operators and admins, not view-only users: customer and pilot
// records hold contact details); changing needs System Settings.
import type { Express, Response } from "express";
import { z } from "zod";
import { storage } from "../storage";
import {
  insertOpsAircraftSchema,
  insertOpsBatterySchema,
  insertOpsCustomerSchema,
  insertOpsMaintenanceRecordSchema,
  insertOpsPilotSchema,
  isMaintenanceDue,
  type OperationsSummary,
} from "@shared/schema";
import { OPS_KINDS, type OpsKind } from "../storage/opsRecords";
import { AiNotConfiguredError, aiAdvisorService } from "../services/AiAdvisorService";
import type { RouteDeps } from "./deps";

/** URL segment, schema and display name of each record kind. */
const OPS_ROUTES: Record<OpsKind, { path: string; schema: z.ZodObject<any>; label: string }> = {
  customers: { path: "customers", schema: insertOpsCustomerSchema, label: "Customer" },
  aircraft: { path: "aircraft", schema: insertOpsAircraftSchema, label: "Aircraft" },
  pilots: { path: "pilots", schema: insertOpsPilotSchema, label: "Pilot" },
  batteries: { path: "batteries", schema: insertOpsBatterySchema, label: "Battery" },
  maintenance: { path: "maintenance", schema: insertOpsMaintenanceRecordSchema, label: "Maintenance record" },
};

function validationError(res: Response, error: z.ZodError) {
  return res.status(400).json({
    success: false,
    error: error.issues.map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`).join("; "),
  });
}

/**
 * The fields of an update body that the client actually sent, validated.
 * zod's partial() would fill in defaults (status "lead", ...) for fields the
 * client left out, so only keys present in the body are kept.
 */
export function parseOpsUpdate(schema: z.ZodObject<any>, body: unknown): z.ZodSafeParseResult<Record<string, unknown>> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return schema.partial().safeParse(null) as z.ZodSafeParseResult<Record<string, unknown>>;
  }
  const result = schema.partial().safeParse(body);
  if (!result.success) return result;
  const sent = new Set(Object.keys(body));
  return { ...result, data: Object.fromEntries(Object.entries(result.data).filter(([key]) => sent.has(key))) };
}

export async function buildOperationsSummary(): Promise<OperationsSummary> {
  const [customers, aircraft, batteries, maintenance, missions, flightSessions] = await Promise.all([
    storage.listOpsRecords("customers"),
    storage.listOpsRecords("aircraft"),
    storage.listOpsRecords("batteries"),
    storage.listOpsRecords("maintenance"),
    storage.getAllMissions(),
    storage.getAllFlightSessions(),
  ]);
  const completed = flightSessions.filter((session) => session.status === "completed");
  const totalSeconds = completed.reduce((sum, session) => sum + Number(session.totalFlightTime || 0), 0);
  return {
    customerCount: customers.length,
    activeAircraft: aircraft.filter((entry) => entry.status === "active").length,
    readyBatteries: batteries.filter((entry) => entry.status === "ready").length,
    dueMaintenance: maintenance.filter((entry) => isMaintenanceDue(entry)).length,
    missionCount: missions.length,
    completedFlightSessions: completed.length,
    totalFlightHours: Number((totalSeconds / 3600).toFixed(1)),
  };
}

export function registerOperationsRoutes(app: Express, deps: RouteDeps): void {
  app.get("/api/ops/summary", async (_req, res) => {
    try {
      res.json(await buildOperationsSummary());
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || "Failed to build operations summary" });
    }
  });

  for (const kind of OPS_KINDS) {
    const { path, schema, label } = OPS_ROUTES[kind];
    const base = `/api/ops/${path}`;

    app.get(base, async (_req, res) => {
      try {
        res.json(await storage.listOpsRecords(kind));
      } catch (error: any) {
        res.status(500).json({ success: false, error: error?.message || `Failed to list ${path}` });
      }
    });

    app.post(base, async (req, res) => {
      const parsed = schema.safeParse(req.body ?? {});
      if (!parsed.success) return validationError(res, parsed.error);
      try {
        res.status(201).json(await storage.createOpsRecord(kind, parsed.data as any));
      } catch (error: any) {
        res.status(500).json({ success: false, error: error?.message || `Failed to create ${label.toLowerCase()}` });
      }
    });

    app.patch(`${base}/:id`, async (req, res) => {
      const parsed = parseOpsUpdate(schema, req.body);
      if (!parsed.success) return validationError(res, parsed.error);
      try {
        const updated = await storage.updateOpsRecord(kind, req.params.id, parsed.data as any);
        if (!updated) return res.status(404).json({ success: false, error: `${label} not found` });
        res.json(updated);
      } catch (error: any) {
        res.status(500).json({ success: false, error: error?.message || `Failed to update ${label.toLowerCase()}` });
      }
    });

    app.delete(`${base}/:id`, async (req, res) => {
      try {
        await storage.deleteOpsRecord(kind, req.params.id);
        res.json({ success: true });
      } catch (error: any) {
        res.status(500).json({ success: false, error: error?.message || `Failed to delete ${label.toLowerCase()}` });
      }
    });
  }

  app.get("/api/ai/status", async (_req, res) => {
    try {
      res.json(await aiAdvisorService.getStatus());
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || "Failed to get AI status" });
    }
  });

  app.post("/api/ai/operations-brief", async (_req, res) => {
    try {
      const [summary, customers, aircraft, batteries, maintenance, missions] = await Promise.all([
        buildOperationsSummary(),
        storage.listOpsRecords("customers"),
        storage.listOpsRecords("aircraft"),
        storage.listOpsRecords("batteries"),
        storage.listOpsRecords("maintenance"),
        storage.getAllMissions(),
      ]);
      const recentMissionNames = missions
        .slice(0, 5)
        .map((mission) => String(mission.name || "").trim())
        .filter(Boolean);
      const insight = await aiAdvisorService.generateOperationsInsight({
        summary,
        customers,
        aircraft,
        batteries,
        maintenance,
        recentMissionNames,
      });
      res.json({
        ...insight,
        context: { missionsConsidered: recentMissionNames, completedFlightSessions: summary.completedFlightSessions },
      });
    } catch (error: any) {
      const notConfigured = error instanceof AiNotConfiguredError;
      if (!notConfigured) deps.pushDebugEvent("warn", "ai.operations-brief", error?.message || "AI brief failed");
      res.status(notConfigured ? 409 : 502).json({ success: false, error: error?.message || "Failed to generate AI operations brief" });
    }
  });
}
