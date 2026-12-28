// Routes moved out of server/routes.ts (registerRoutes) by script/extract-routes.ts.
import type { Express } from "express";
import { readFile } from "fs/promises";
import { mapping3DService } from "../services/index.js";
import { USE_DB, mappingState, scheduleRuntimeStatePersist } from "./shared";
import type { RouteDeps } from "./deps";

export function registerMappingRoutes(app: Express, deps: RouteDeps): void {
  // Local 3D mapping API (GPS-denied visual odometry ingestion + reconstruction artifact generation)
  app.get("/api/mapping/3d/status", async (_req, res) => {
    const trajectoryPreview = mappingState.trajectory.slice(-20);
    res.json({
      success: true,
      status: {
        active: mappingState.active,
        framesCaptured: mappingState.framesCaptured,
        coveragePercent: mappingState.coveragePercent,
        confidence: mappingState.confidence,
        distanceEstimate: Math.round(mappingState.distanceEstimate * 10) / 10,
        lastFrameAt: mappingState.lastFrameAt,
        lastModelPath: mappingState.lastModelPath,
        lastModelGeneratedAt: mappingState.lastModelGeneratedAt,
        trajectoryPreview,
      },
    });
  });

  app.post("/api/mapping/3d/frame", async (req, res) => {
    if (!mappingState.active) {
      return res.status(409).json({ success: false, error: "3D mapping is not active" });
    }

    const now = Date.now();
    // Non-numeric or absurd values are treated as 0: one NaN used to make the
    // track position and distance NaN for the rest of the session.
    const num = (v: unknown, limit: number) => {
      const n = Number(v);
      return Number.isFinite(n) ? Math.max(-limit, Math.min(limit, n)) : 0;
    };
    const frameWidth = num(req.body?.frameWidth, 100_000);
    const frameHeight = num(req.body?.frameHeight, 100_000);
    const odometryDx = num(req.body?.odometry?.dx, 1_000);
    const odometryDy = num(req.body?.odometry?.dy, 1_000);
    const odometryConfidence = Math.max(0, Math.min(1, num(req.body?.odometry?.confidence, 1)));
    const detections = Array.isArray(req.body?.detections) ? req.body.detections.slice(0, 500) : [];

    mappingState.framesCaptured += 1;
    mappingState.trackX += odometryDx;
    mappingState.trackY += odometryDy;
    mappingState.distanceEstimate += Math.sqrt(odometryDx ** 2 + odometryDy ** 2);
    mappingState.trajectory.push({
      x: Math.round(mappingState.trackX * 100) / 100,
      y: Math.round(mappingState.trackY * 100) / 100,
      t: now,
      conf: odometryConfidence,
    });
    if (mappingState.trajectory.length > 5000) {
      mappingState.trajectory = mappingState.trajectory.slice(-5000);
    }
    mappingState.lastFrameAt = new Date(now).toISOString();

    // Build a coarse coverage map based on detected object centroids.
    const cols = 20;
    const rows = 20;
    const width = Math.max(frameWidth, 1);
    const height = Math.max(frameHeight, 1);
    for (const detection of detections) {
      const cx = num(detection?.x, 100_000) + num(detection?.width, 100_000) / 2;
      const cy = num(detection?.y, 100_000) + num(detection?.height, 100_000) / 2;
      const bx = Math.max(0, Math.min(cols - 1, Math.floor((cx / width) * cols)));
      const by = Math.max(0, Math.min(rows - 1, Math.floor((cy / height) * rows)));
      mappingState.coverageBins.add(`${bx}:${by}`);
    }

    const coverageFromBins = (mappingState.coverageBins.size / (cols * rows)) * 100;
    const coverageFromFrames = Math.min(100, mappingState.framesCaptured / 2);
    mappingState.coveragePercent = Math.round(Math.min(100, Math.max(coverageFromBins, coverageFromFrames)));
    mappingState.confidence = Math.round(
      Math.min(
        100,
        Math.max(
          5,
          (mappingState.coveragePercent * 0.45) +
            (Math.min(mappingState.framesCaptured, 300) / 3) * 0.35 +
            (odometryConfidence * 100) * 0.2,
        ),
      ),
    );

    if (USE_DB && mappingState.framesCaptured % 5 === 0) {
      try {
        mapping3DService.upsertSession({
          active: mappingState.active,
          framesCaptured: mappingState.framesCaptured,
          coveragePercent: mappingState.coveragePercent,
          confidence: mappingState.confidence,
          trackX: mappingState.trackX,
          trackY: mappingState.trackY,
          distanceEstimate: mappingState.distanceEstimate,
          coverageBins: Array.from(mappingState.coverageBins),
          trajectory: [...mappingState.trajectory],
          lastFrameAt: mappingState.lastFrameAt,
        });
      } catch (e) {
        console.warn("[mapping] DB upsert skipped:", (e as any)?.message);
      }
    }
    res.json({
      success: true,
      framesCaptured: mappingState.framesCaptured,
      coveragePercent: mappingState.coveragePercent,
      confidence: mappingState.confidence,
    });
    scheduleRuntimeStatePersist();
  });

  app.post("/api/mapping/3d/reset", async (_req, res) => {
    if (USE_DB) {
      mapping3DService.resetSession();
    }
    mappingState.framesCaptured = 0;
    mappingState.coveragePercent = 0;
    mappingState.confidence = 0;
    mappingState.trackX = 0;
    mappingState.trackY = 0;
    mappingState.distanceEstimate = 0;
    mappingState.coverageBins.clear();
    mappingState.trajectory = [];
    mappingState.lastFrameAt = null;
    mappingState.lastModelPath = null;
    mappingState.lastModelGeneratedAt = null;
    mappingState.active = true;
    deps.broadcast("mapping_3d_reset", { at: new Date().toISOString() });
    scheduleRuntimeStatePersist();
    res.json({ success: true });
  });

  app.post("/api/mapping/3d/reconstruct", async (_req, res) => {
    if (mappingState.framesCaptured < 10) {
      return res.status(400).json({
        success: false,
        error: "Insufficient data for reconstruction (need at least 10 frames)",
      });
    }

    const session = {
      id: "default",
      active: mappingState.active,
      framesCaptured: mappingState.framesCaptured,
      coveragePercent: mappingState.coveragePercent,
      confidence: mappingState.confidence,
      trackX: mappingState.trackX,
      trackY: mappingState.trackY,
      distanceEstimate: mappingState.distanceEstimate,
      coverageBins: Array.from(mappingState.coverageBins),
      trajectory: mappingState.trajectory,
      lastFrameAt: mappingState.lastFrameAt,
      updatedAt: new Date().toISOString(),
    };

    const { model } = mapping3DService.createModel(session);
    mappingState.lastModelPath = model.jsonPath;
    mappingState.lastModelGeneratedAt = model.generatedAt;
    scheduleRuntimeStatePersist();
    deps.broadcast("mapping_3d_reconstructed", {
      modelPath: model.jsonPath,
      generatedAt: model.generatedAt,
      frameCount: model.framesCaptured,
      coveragePercent: model.coveragePercent,
      confidence: model.confidence,
    });

    res.json({
      success: true,
      modelPath: model.jsonPath,
      plyPath: model.plyPath,
      generatedAt: model.generatedAt,
      frameCount: model.framesCaptured,
      coveragePercent: model.coveragePercent,
      confidence: model.confidence,
    });
  });

  app.get("/api/mapping/3d/model/latest", async (_req, res) => {
    if (USE_DB) {
      const latest = mapping3DService.getLatestModel();
      if (latest) {
        const content = mapping3DService.getModelJson(latest.id);
        if (content) {
          res.setHeader("Content-Type", "application/json");
          return res.send(content);
        }
      }
    }
    if (!mappingState.lastModelPath) {
      return res.status(404).json({ success: false, error: "No 3D model generated yet" });
    }
    try {
      const content = await readFile(mappingState.lastModelPath, "utf-8");
      res.setHeader("Content-Type", "application/json");
      res.send(content);
    } catch {
      res.status(404).json({ success: false, error: "Latest model file is unavailable" });
    }
  });

  app.get("/api/mapping/3d/models", async (_req, res) => {
    const limit = Math.min(50, Math.max(1, Number((_req as any).query?.limit) || 20));
    const models = USE_DB ? mapping3DService.listModels(limit) : [];
    res.json({ success: true, models });
  });

  app.get("/api/mapping/3d/model/:id/ply", async (req, res) => {
    const id = String(req.params?.id || "").trim();
    if (!id) return res.status(400).json({ success: false, error: "Model id required" });
    const content = USE_DB ? mapping3DService.getModelPly(id) : null;
    if (!content) return res.status(404).json({ success: false, error: "PLY not found" });
    res.setHeader("Content-Type", "text/plain");
    res.setHeader("Content-Disposition", `attachment; filename="${id}.ply"`);
    res.send(content);
  });
}
