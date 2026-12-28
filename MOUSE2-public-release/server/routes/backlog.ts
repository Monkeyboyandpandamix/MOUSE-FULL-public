// Routes moved out of server/routes.ts (registerRoutes) by script/extract-routes.ts.
import type { Express } from "express";
import { storage } from "../storage";
import { normalizeClientRequestId } from "../offlineSyncIdempotency";
import {
insertFlightLogSchema,insertMediaAssetSchema,insertOfflineBacklogSchema,insertSensorDataSchema
} from "@shared/schema";
import { ZodError } from "zod";
import { fromError } from "zod-validation-error";
import {
appendCloudDocument,deleteCloudDocument,logCloudErr,syncCloudDocument
} from "../cloudSync";
import {
requestSession
} from "../routes/middleware";
import { offlineSyncIdempotency } from "./shared";
import type { RouteDeps } from "./deps";

export function registerBacklogRoutes(app: Express, deps: RouteDeps): void {
  // Offline Backlog API - for syncing data when drone reconnects
  app.get("/api/backlog", async (req, res) => {
    try {
      const { droneId } = req.query;
      const backlog = await storage.getPendingBacklog(droneId as string | undefined);
      res.json(backlog);
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch backlog" });
    }
  });

  app.post("/api/backlog", async (req, res) => {
    try {
      const validated = insertOfflineBacklogSchema.parse(req.body);
      const item = await storage.createBacklogItem(validated);
      void syncCloudDocument("offline_backlog", item.id, item, { session: requestSession(req) }).catch(logCloudErr);
      res.json(item);
    } catch (error) {
      if (error instanceof ZodError) {
        res.status(400).json({ error: error.issues });
      } else {
        res.status(500).json({ error: "Failed to create backlog item" });
      }
    }
  });

  /** clientRequestIds being written right now (not persisted: a restart ends them). */
  const backlogSyncInFlight = new Set<string>();

  app.post("/api/backlog/sync", async (req, res) => {
    try {
      const items = req.body?.items;
      
      if (!Array.isArray(items)) {
        return res.status(400).json({ error: "Items must be an array" });
      }
      
      const results: Array<{ id: string | null; clientRequestId: string | null; status: "synced" | "failed" | "duplicate" | "in_progress"; error?: string }> = [];
      for (const item of items) {
        const itemId = typeof item?.id === "string" ? item.id : null;
        let validatedItem: any;
        try {
          validatedItem = insertOfflineBacklogSchema.parse(item);
        } catch (error: any) {
          const validationError =
            error instanceof ZodError
              ? fromError(error).toString()
              : error?.message || "Invalid backlog item payload";
          results.push({
            id: itemId,
            clientRequestId: null,
            status: "failed",
            error: validationError,
          });
          continue;
        }

        let clientRequestId: string | null = null;
        try {
          clientRequestId = normalizeClientRequestId(validatedItem?.clientRequestId ?? itemId);
        } catch (error: any) {
          results.push({
            id: itemId,
            clientRequestId: null,
            status: "failed",
            error: error?.message || "Invalid clientRequestId",
          });
          continue;
        }

        const existing = offlineSyncIdempotency.get(clientRequestId);
        if (existing && existing.status === "synced") {
          results.push({ id: itemId, clientRequestId, status: "duplicate" });
          continue;
        }
        // S10: two syncs of the same item at once both passed the check above
        // and stored it twice. The second is told to retry instead.
        if (backlogSyncInFlight.has(clientRequestId)) {
          results.push({ id: itemId, clientRequestId, status: "in_progress", error: "Another sync of this item is running; retry later" });
          continue;
        }
        backlogSyncInFlight.add(clientRequestId);

        try {
          const dataType = String(validatedItem?.dataType || "").trim().toLowerCase();
          // Each record goes through the schema its direct route uses: the
          // server assigns ids, and out-of-range values are refused here too.
          if (dataType === "telemetry") {
            const data = insertFlightLogSchema.parse(validatedItem.data ?? {});
            await storage.createFlightLog(data);
            void appendCloudDocument("flight_logs", data, { session: requestSession(req) }).catch(logCloudErr);
          } else if (dataType === "sensor") {
            const data = insertSensorDataSchema.parse(validatedItem.data ?? {});
            await storage.createSensorData(data);
            void appendCloudDocument("sensor_data", data, { session: requestSession(req) }).catch(logCloudErr);
          } else if (dataType === "media") {
            const data = insertMediaAssetSchema.parse(validatedItem.data ?? {});
            await storage.createMediaAsset(data);
            void appendCloudDocument("media_assets", data, { session: requestSession(req) }).catch(logCloudErr);
          } else if (dataType === "event") {
            void appendCloudDocument(
              "flight_events",
              {
                sessionId: validatedItem?.data?.sessionId || null,
                eventType: String(validatedItem?.data?.eventType || "offline_event"),
                eventData: validatedItem?.data || {},
                recordedAt: validatedItem?.recordedAt || new Date().toISOString(),
              },
              { session: requestSession(req) },
            ).catch(logCloudErr);
          } else {
            throw new Error(`Unsupported backlog dataType: ${dataType || "unknown"}`);
          }
          
          if (itemId) {
            await storage.markBacklogSynced(itemId);
            void deleteCloudDocument("offline_backlog", itemId).catch(logCloudErr);
          }
          offlineSyncIdempotency.set(clientRequestId, { status: "synced" });
          results.push({ id: itemId, clientRequestId, status: "synced" });
        } catch (err: any) {
          offlineSyncIdempotency.set(clientRequestId, { status: "failed", error: err?.message || "sync failed" });
          results.push({ id: itemId, clientRequestId, status: "failed", error: err?.message || "sync failed" });
        } finally {
          backlogSyncInFlight.delete(clientRequestId);
        }
      }
      
      deps.broadcast("backlog_synced", { count: results.filter(r => r.status === "synced" || r.status === "duplicate").length });
      res.json({ success: true, results });
    } catch (error) {
      res.status(500).json({ error: "Failed to sync backlog" });
    }
  });

  app.patch("/api/backlog/:id/synced", async (req, res) => {
    try {
      await storage.markBacklogSynced(req.params.id);
      void deleteCloudDocument("offline_backlog", req.params.id).catch(logCloudErr);
      res.json({ success: true });
    } catch (error) {
      res.status(500).json({ error: "Failed to mark as synced" });
    }
  });

  // Registered before DELETE /api/backlog/:id, which used to catch it (deleting
  // an item with the id "clear" instead of clearing the synced items).
  app.delete("/api/backlog/clear", async (req, res) => {
    try {
      const { droneId } = req.query;
      await storage.clearSyncedBacklog(droneId as string | undefined);
      res.json({ success: true });
    } catch (error) {
      res.status(500).json({ error: "Failed to clear synced backlog" });
    }
  });

  app.delete("/api/backlog/:id", async (req, res) => {
    try {
      await storage.deleteBacklogItem(req.params.id);
      void deleteCloudDocument("offline_backlog", req.params.id).catch(logCloudErr);
      res.json({ success: true });
    } catch (error) {
      res.status(500).json({ error: "Failed to delete backlog item" });
    }
  });
}
