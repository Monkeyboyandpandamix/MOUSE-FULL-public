// Routes moved out of server/routes.ts (registerRoutes) by script/extract-routes.ts.
import type { Express } from "express";
import { storage } from "../storage";
import {
insertMediaAssetSchema,updateMediaAssetSchema,type InsertMediaAsset
} from "@shared/schema";
import { isInsideMediaStaging } from "../services/mediaStaging";
import { MEDIA_STAGING_DIR } from "./shared";
import { ZodError } from "zod";
import {
deleteCloudDocument,logCloudErr,syncCloudDocument
} from "../cloudSync";
import {
requestSession
} from "../routes/middleware";
import type { RouteDeps } from "./deps";

export function registerMediaRoutes(app: Express, deps: RouteDeps): void {
  // Media Assets API
  app.get("/api/media", async (req, res) => {
    try {
      const { droneId, sessionId, status } = req.query;
      let assets;
      
      if (droneId) {
        assets = await storage.getMediaAssetsByDrone(droneId as string);
      } else if (sessionId) {
        assets = await storage.getMediaAssetsBySession(sessionId as string);
      } else if (status === "pending") {
        assets = await storage.getPendingMediaAssets();
      } else {
        // Return the most recent assets across ALL drones (file-storage backend
        // historically filtered by droneId === "" which never matched real
        // entries — empty/null droneId was treated as "no drone" and dropped).
        const all = (await (storage as any).getAllMediaAssets?.()) as any[] | undefined;
        if (Array.isArray(all)) {
          assets = all
            .sort((a: any, b: any) =>
              new Date(b.capturedAt || 0).getTime() - new Date(a.capturedAt || 0).getTime(),
            )
            .slice(0, 100);
        } else {
          assets = await storage.getMediaAssetsByDrone("", 100);
        }
      }
      
      res.json(assets);
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch media assets" });
    }
  });

  app.get("/api/media/:id", async (req, res) => {
    try {
      const asset = await storage.getMediaAsset(req.params.id);
      if (!asset) {
        return res.status(404).json({ error: "Media asset not found" });
      }
      res.json(asset);
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch media asset" });
    }
  });

  app.post("/api/media", async (req, res) => {
    try {
      const validated = insertMediaAssetSchema.parse(req.body);
      const asset = await storage.createMediaAsset(validated);
      deps.broadcast("media_captured", asset);
      // Only a file the server staged itself may be queued for upload (see mediaStaging.ts).
      if (asset.syncStatus === "pending" && asset.storagePath && isInsideMediaStaging(asset.storagePath, MEDIA_STAGING_DIR)) {
        await storage.createBacklogItem({
          droneId: asset.droneId || null,
          dataType: "media",
          data: {
            mediaAssetId: asset.id,
            fileName: asset.filename,
            mimeType: asset.mimeType,
          },
          priority: 2,
          localFilePath: asset.storagePath,
          fileChecksum: null,
          syncStatus: "pending",
          syncAttempts: 0,
          lastSyncAttempt: null,
          syncError: asset.syncError || "Cloud unavailable",
          recordedAt: asset.capturedAt,
        });
      }
      void syncCloudDocument("media_assets", asset.id, asset, { session: requestSession(req) }).catch(logCloudErr);
      res.json(asset);
    } catch (error) {
      if (error instanceof ZodError) {
        res.status(400).json({ error: error.issues });
      } else {
        res.status(500).json({ error: "Failed to create media asset" });
      }
    }
  });

  app.patch("/api/media/:id", async (req, res) => {
    try {
      const asset = await storage.updateMediaAsset(req.params.id, updateMediaAssetSchema.parse(req.body ?? {}) as Partial<InsertMediaAsset>);
      if (!asset) {
        return res.status(404).json({ error: "Media asset not found" });
      }
      void syncCloudDocument("media_assets", asset.id, asset, { session: requestSession(req) }).catch(logCloudErr);
      res.json(asset);
    } catch (error) {
      if (error instanceof ZodError) return res.status(400).json({ error: error.issues });
      res.status(500).json({ error: "Failed to update media asset" });
    }
  });

  app.delete("/api/media/:id", async (req, res) => {
    try {
      await storage.deleteMediaAsset(req.params.id);
      void deleteCloudDocument("media_assets", req.params.id).catch(logCloudErr);
      res.json({ success: true });
    } catch (error) {
      res.status(500).json({ error: "Failed to delete media asset" });
    }
  });
}
