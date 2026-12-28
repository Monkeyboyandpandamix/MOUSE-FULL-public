// Routes moved out of server/routes.ts (registerRoutes) by script/extract-routes.ts.
import type { Express } from "express";
import { randomBytes } from "crypto";
import {
appendCloudDocument,logCloudErr
} from "../cloudSync";
import {
type ServerSession
} from "../sessionStore";
import { automationService } from "../services/index.js";
import {
hasServerPermission
} from "../routes/middleware";
import {
  USE_DB,
  commandService,
  AutomationRunRecord,
  automationRuns,
  scheduleRuntimeStatePersist,
  setAutomationRun,
  getAutomationRuns,
} from "./shared";
import type { RouteDeps } from "./deps";

export function registerAutomationRoutes(app: Express, deps: RouteDeps): void {
  const resolveAutomationCommand = (
    trigger: string,
    code: string,
  ): { type: string; payload: Record<string, unknown>; reason: string } | null => {
    // COV7-AUTO-RTL: words in comments are not commands ("// do not arm" used to arm).
    const normalizedCode = String(code || "").replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, " ");
    const triggerValue = String(trigger || "").trim().toLowerCase();

    // GPS-denied navigation: ekfSourceSet(N) -> MAV_CMD_SET_EKF_SOURCE_SET (checked first:
    // the words below would otherwise match inside a GPS-loss recipe).
    const ekfSetMatch = normalizedCode.match(/ekfSourceSet\s*\(\s*([123])\s*\)/);
    if (ekfSetMatch) {
      return { type: "ekf_source_set", payload: { set: Number(ekfSetMatch[1]) }, reason: "Detected EKF source set command in script" };
    }
    const takeoffMatch = normalizedCode.match(/takeoff\s*\(\s*([0-9]+(?:\.[0-9]+)?)/i);
    if (takeoffMatch) {
      const altitude = Number(takeoffMatch[1]);
      return {
        type: "takeoff",
        payload: { altitude: Number.isFinite(altitude) ? altitude : 20 },
        reason: "Detected takeoff command in script",
      };
    }
    if (/returnToBase|return to base|\brtl\b/i.test(normalizedCode)) {
      return { type: "rtl", payload: {}, reason: "Detected return-to-launch command in script" };
    }
    if (/\bland\b/i.test(normalizedCode)) {
      return { type: "land", payload: {}, reason: "Detected land command in script" };
    }
    if (/\bdisarm\b/i.test(normalizedCode)) {
      return { type: "disarm", payload: {}, reason: "Detected disarm command in script" };
    }
    if (/\barm\b/i.test(normalizedCode)) {
      return { type: "arm", payload: {}, reason: "Detected arm command in script" };
    }

    if (triggerValue === "battery_low" || triggerValue === "gps_lost" || triggerValue === "disconnect") {
      return { type: "rtl", payload: {}, reason: `Mapped ${triggerValue} trigger to RTL failsafe` };
    }
    if (triggerValue === "landing") {
      return { type: "land", payload: {}, reason: "Mapped landing trigger to LAND command" };
    }
    if (triggerValue === "takeoff") {
      return { type: "takeoff", payload: { altitude: 20 }, reason: "Mapped takeoff trigger to TAKEOFF command" };
    }

    return null;
  };

  app.get("/api/automation/scripts", async (req: any, res) => {
    const session = req.serverSession as ServerSession | undefined;
    if (!session) return res.status(401).json({ success: false, error: "Authentication required" });
    const recipes = automationService.getRecipes(session.userId);
    return res.json({ success: true, scripts: recipes });
  });

  app.post("/api/automation/scripts", async (req: any, res) => {
    const session = req.serverSession as ServerSession | undefined;
    if (!session) return res.status(401).json({ success: false, error: "Authentication required" });
    const name = String(req.body?.name || "New Recipe").trim();
    const description = String(req.body?.description || "").trim();
    const trigger = String(req.body?.trigger || "manual").trim().toLowerCase();
    const code = String(req.body?.code || "").trim();
    const enabled = Boolean(req.body?.enabled ?? false);
    const recipe = automationService.createRecipe({
      userId: session.userId,
      name,
      description: description || undefined,
      trigger,
      code,
      enabled,
    });
    return res.json({ success: true, script: recipe });
  });

  app.patch("/api/automation/scripts/:id", async (req: any, res) => {
    const session = req.serverSession as ServerSession | undefined;
    if (!session) return res.status(401).json({ success: false, error: "Authentication required" });
    const id = String(req.params?.id || "").trim();
    if (!id) return res.status(400).json({ success: false, error: "Script id required" });
    const existing = automationService.getRecipe(id);
    if (!existing) return res.status(404).json({ success: false, error: "Script not found" });
    if (existing.userId !== session.userId) return res.status(403).json({ success: false, error: "Forbidden" });
    const updates: Record<string, unknown> = {};
    if (req.body?.name !== undefined) updates.name = String(req.body.name).trim();
    if (req.body?.description !== undefined) updates.description = String(req.body.description).trim();
    if (req.body?.trigger !== undefined) updates.trigger = String(req.body.trigger).trim().toLowerCase();
    if (req.body?.code !== undefined) updates.code = String(req.body.code);
    if (req.body?.enabled !== undefined) updates.enabled = Boolean(req.body.enabled);
    const recipe = automationService.updateRecipe(id, updates);
    return res.json({ success: true, script: recipe });
  });

  app.delete("/api/automation/scripts/:id", async (req: any, res) => {
    const session = req.serverSession as ServerSession | undefined;
    if (!session) return res.status(401).json({ success: false, error: "Authentication required" });
    const id = String(req.params?.id || "").trim();
    if (!id) return res.status(400).json({ success: false, error: "Script id required" });
    const existing = automationService.getRecipe(id);
    if (!existing) return res.status(404).json({ success: false, error: "Script not found" });
    if (existing.userId !== session.userId) return res.status(403).json({ success: false, error: "Forbidden" });
    automationService.deleteRecipe(id);
    return res.json({ success: true });
  });

  app.post("/api/automation/scripts/execute", async (req: any, res) => {
    try {
      const session = req.serverSession as ServerSession | undefined;
      if (!session) {
        return res.status(401).json({ success: false, error: "Authentication required" });
      }

      const scriptId = String(req.body?.scriptId || "").trim();
      const scriptName = String(req.body?.scriptName || req.body?.name || "").trim();
      const trigger = String(req.body?.trigger || "manual").trim().toLowerCase();
      const reason = String(req.body?.reason || "Manual run").trim();
      const code = String(req.body?.code || "").trim();
      const connectionString = String(req.body?.connectionString || "").trim();

      if (!scriptId) return res.status(400).json({ success: false, error: "scriptId is required" });
      if (!scriptName) return res.status(400).json({ success: false, error: "scriptName is required" });

      const now = new Date().toISOString();
      const runId = `${Date.now()}-${randomBytes(4).toString("hex")}`;
      const run: AutomationRunRecord = {
        id: runId,
        scriptId,
        scriptName,
        trigger,
        reason,
        status: "queued",
        error: null,
        result: null,
        createdAt: now,
        updatedAt: now,
        commandId: null,
        requestedBy: {
          userId: session.userId,
          role: session.role,
          name: session.name,
        },
      };
      setAutomationRun(runId, run);
      if (!USE_DB && automationRuns.size > 1000) {
        const oldest = automationRuns.keys().next().value;
        if (oldest) automationRuns.delete(oldest);
      }
      scheduleRuntimeStatePersist();

      const planned = resolveAutomationCommand(trigger, code);
      if (!planned) {
        run.status = "failed";
        run.error = "Script has no safe executable backend command mapping";
        run.updatedAt = new Date().toISOString();
        setAutomationRun(runId, run);
        scheduleRuntimeStatePersist();
        deps.broadcast("automation_run_update", run);
        return res.status(400).json({ success: false, run, error: run.error });
      }

      const requiredPermission = deps.commandPermissionForType(planned.type);
      if (!hasServerPermission(session, requiredPermission)) {
        run.status = "failed";
        run.error = `Insufficient permissions: ${requiredPermission} required`;
        run.updatedAt = new Date().toISOString();
        setAutomationRun(runId, run);
        scheduleRuntimeStatePersist();
        deps.broadcast("automation_run_update", run);
        return res.status(403).json({ success: false, run, error: run.error });
      }

      run.status = "running";
      run.updatedAt = new Date().toISOString();
      setAutomationRun(runId, run);
      scheduleRuntimeStatePersist();
      deps.broadcast("automation_run_update", run);

      const commandRecord = await commandService.dispatchAndWait(
        {
          type: planned.type,
          payload: { ...planned.payload, connectionString },
          requestedBy: { userId: session.userId, role: session.role, name: session.name },
          timeoutMs: 15000,
        },
        async () =>
          deps.executeUnifiedCommand({
            type: planned.type,
            payload: planned.payload,
            connectionString,
          }),
      );

      run.commandId = commandRecord.id;
      run.result = {
        commandType: planned.type,
        commandStatus: commandRecord.status,
        dispatchReason: planned.reason,
      };
      if (commandRecord.status === "acked") {
        run.status = "completed";
        run.error = null;
        const recipe = automationService.getRecipe(scriptId);
        if (recipe && recipe.userId === session.userId) {
          automationService.updateRecipe(scriptId, { lastRun: now });
        }
      } else {
        run.status = "failed";
        run.error = commandRecord.error || "Automation command failed";
      }
      run.updatedAt = new Date().toISOString();
      setAutomationRun(runId, run);
      scheduleRuntimeStatePersist();
      deps.broadcast("automation_run_update", run);
      void appendCloudDocument("automation_runs", run, { session }).catch(logCloudErr);

      return res.json({
        success: run.status === "completed",
        run,
        command: commandRecord,
      });
    } catch (error: any) {
      return res.status(500).json({ success: false, error: error?.message || "Automation execution failed" });
    }
  });

  app.get("/api/automation/runs", async (req, res) => {
    const scriptId = String(req.query.scriptId || "").trim();
    const limit = Math.max(1, Math.min(500, Number(req.query.limit || 100)));
    // Newest first: the DB store already returns them that way (createdAt DESC),
    // the in-memory store in insertion order.
    const all = USE_DB ? getAutomationRuns() : getAutomationRuns().reverse();
    const filtered = scriptId ? all.filter((run) => run.scriptId === scriptId) : all;
    return res.json({ success: true, runs: filtered.slice(0, limit) });
  });
}
