// Routes moved out of server/routes.ts (registerRoutes) by script/extract-routes.ts.
import type { Express } from "express";
import os from "os";
import {
appendCloudDocument,deleteCloudDocument,logCloudErr,syncCloudDocument
} from "../cloudSync";
import {
requestSession
} from "../routes/middleware";
import { AudioSessionMode, AudioBridgeSession, audioState, scheduleRuntimeStatePersist } from "./shared";
import type { RouteDeps } from "./deps";

export function registerAudioRoutes(app: Express, deps: RouteDeps): void {
  // Audio control API (cross-platform with local fallbacks)
  app.get("/api/audio/status", async (_req, res) => {
    res.json({
      success: true,
      platform: os.platform(),
      state: audioState,
      bridgeSessions: Array.from(deps.audioBridgeSessions.values()),
    });
  });

  app.get("/api/audio/session", async (req, res) => {
    const session = requestSession(req);
    if (!session) return res.status(401).json({ success: false, error: "Authentication required" });
    const items = Array.from(deps.audioBridgeSessions.values()).filter((s) =>
      session.role === "admin" ? true : s.userId === session.userId,
    );
    res.json({ success: true, sessions: items });
  });

  app.post("/api/audio/session/join", async (req, res) => {
    const session = requestSession(req);
    if (!session) return res.status(401).json({ success: false, error: "Authentication required" });
    const droneId = String(req.body?.droneId || "").trim();
    const mode = String(req.body?.mode || "duplex").trim() as AudioSessionMode;
    if (!droneId) return res.status(400).json({ success: false, error: "droneId is required" });
    if (!["listen", "talk", "duplex"].includes(mode)) {
      return res.status(400).json({ success: false, error: "Invalid mode" });
    }

    const id = `${session.userId}:${droneId}`;
    const now = new Date().toISOString();
    const updated: AudioBridgeSession = {
      sessionId: id,
      userId: session.userId,
      userRole: session.role || "viewer",
      userName: session.name || session.userId,
      droneId,
      mode,
      connectedAt: deps.audioBridgeSessions.get(id)?.connectedAt || now,
      updatedAt: now,
      active: true,
    };
    deps.audioBridgeSessions.set(id, updated);
    deps.broadcast("audio_bridge_session", { action: "join", session: updated });
    void syncCloudDocument("audio_bridge_sessions", updated.sessionId, updated, { session }).catch(logCloudErr);
    void appendCloudDocument("operator_actions", {
      action: "audio_session_join",
      mode,
      droneId,
      at: now,
    }, { session, visibility: "admin" }).catch(logCloudErr);

    res.json({ success: true, session: updated });
  });

  app.post("/api/audio/session/leave", async (req, res) => {
    const session = requestSession(req);
    if (!session) return res.status(401).json({ success: false, error: "Authentication required" });
    const droneId = String(req.body?.droneId || "").trim();
    if (!droneId) return res.status(400).json({ success: false, error: "droneId is required" });
    const id = `${session.userId}:${droneId}`;
    const existing = deps.audioBridgeSessions.get(id);
    if (existing) {
      deps.audioBridgeSessions.delete(id);
      deps.broadcast("audio_bridge_session", { action: "leave", session: existing });
      void deleteCloudDocument("audio_bridge_sessions", id).catch(logCloudErr);
      void appendCloudDocument("operator_actions", {
        action: "audio_session_leave",
        droneId,
        at: new Date().toISOString(),
      }, { session, visibility: "admin" }).catch(logCloudErr);
    }
    res.json({ success: true });
  });

  app.get("/api/audio/output/devices", async (_req, res) => {
    const devices = await deps.resolveAudioDevices();
    res.json({
      success: true,
      platform: os.platform(),
      devices,
      selectedDevice: audioState.deviceId,
    });
  });

  app.post("/api/audio/output/select", async (req, res) => {
    const { deviceType, deviceId, volume } = req.body ?? {};
    if (!deviceType || !["gpio", "usb", "buzzer"].includes(deviceType)) {
      return res.status(400).json({ success: false, error: "Invalid deviceType" });
    }

    audioState.deviceType = deviceType;
    if (typeof deviceId === "string" && deviceId.trim()) {
      audioState.deviceId = deviceId.trim();
    }
    if (typeof volume === "number" && Number.isFinite(volume)) {
      audioState.volume = Math.max(0, Math.min(100, Math.round(volume)));
    }

    deps.broadcast("audio_output_selected", { ...audioState });
    scheduleRuntimeStatePersist();
    res.json({ success: true, state: audioState });
  });

  app.post("/api/audio/buzzer", async (req, res) => {
    const tone = String(req.body?.tone || "alert");
    audioState.lastBuzzerTone = tone;
    scheduleRuntimeStatePersist();
    deps.broadcast("audio_buzzer", { tone, at: new Date().toISOString() });
    res.json({ success: true, tone, state: audioState });
  });

  app.post("/api/audio/tts", async (req, res) => {
    const text = String(req.body?.text || "").trim();
    if (!text) {
      return res.status(400).json({ success: false, error: "Text is required" });
    }
    if (text.length > 500) {
      return res.status(400).json({ success: false, error: "Text too long (max 500 chars)" });
    }

    const rate = Number(req.body?.rate ?? 1);
    const voiceType = String(req.body?.voiceType || "default");
    const preview = Boolean(req.body?.preview);
    const engineResult = await deps.runLocalTts(text, rate, voiceType);
    audioState.lastTtsAt = new Date().toISOString();
    scheduleRuntimeStatePersist();

    if (!preview) {
      deps.broadcast("audio_tts", {
        text,
        voiceType,
        rate,
        deviceType: audioState.deviceType,
        at: audioState.lastTtsAt,
      });
    }

    res.json({
      success: true,
      preview,
      playedLocally: engineResult.played,
      engine: engineResult.engine,
      state: audioState,
    });
  });

  app.get("/api/audio/live/status", async (_req, res) => {
    res.json({ success: true, live: audioState.live });
  });

  app.post("/api/audio/live/start", async (req, res) => {
    const source = String(req.body?.source || "operator-mic");
    const requestedDeviceType = String(req.body?.deviceType || "").trim();
    if (["gpio", "usb", "buzzer"].includes(requestedDeviceType)) {
      audioState.deviceType = requestedDeviceType as "gpio" | "usb" | "buzzer";
    }
    audioState.live = {
      active: true,
      source,
      startedAt: new Date().toISOString(),
    };
    deps.broadcast("audio_live", { ...audioState.live });
    scheduleRuntimeStatePersist();
    void syncCloudDocument("audio_state", "live", audioState.live, { session: requestSession(req), visibility: "admin" }).catch(logCloudErr);
    res.json({ success: true, live: audioState.live });
  });

  app.post("/api/audio/live/stop", async (_req, res) => {
    audioState.live = {
      active: false,
      source: audioState.live.source,
      startedAt: null,
    };
    deps.broadcast("audio_live", { ...audioState.live });
    scheduleRuntimeStatePersist();
    void syncCloudDocument("audio_state", "live", audioState.live, { session: null, visibility: "admin" }).catch(logCloudErr);
    res.json({ success: true, live: audioState.live });
  });

  // Two-way audio: ground operator mic → drone speaker streaming.
  // Auth: covered by `app.use("/api/audio", requireAuth, requirePermissionForWrites("broadcast_audio"))` above.
  // Accepts base64-encoded Opus/WebM/PCM chunks from MediaRecorder and broadcasts
  // them over the WebSocket `audio_chunk` channel for the connected drone (or any
  // on-board listener) to play.
  const AUDIO_STREAM_MAX_CHUNK_BYTES = 256 * 1024; // 256 KB per chunk hard cap
  const AUDIO_ALLOWED_MIME_PREFIXES = [
    "audio/webm",
    "audio/ogg",
    "audio/opus",
    "audio/wav",
    "audio/mpeg",
    "audio/x-pcm",
  ];

  app.post("/api/audio/stream", async (req, res) => {
    try {
      const chunkBase64 = String(req.body?.chunk || "");
      const mimeTypeRaw = String(req.body?.mimeType || "audio/webm;codecs=opus");
      const mimeType = mimeTypeRaw.split(";")[0].trim().toLowerCase();
      const targetDroneId = req.body?.droneId ? String(req.body.droneId) : null;

      if (!chunkBase64 || chunkBase64.length < 16) {
        res.status(400).json({ success: false, error: "missing or invalid chunk" });
        return;
      }
      const sizeBytes = Math.floor((chunkBase64.length * 3) / 4);
      if (sizeBytes > AUDIO_STREAM_MAX_CHUNK_BYTES) {
        res.status(413).json({ success: false, error: `chunk too large (max ${AUDIO_STREAM_MAX_CHUNK_BYTES} bytes)` });
        return;
      }
      if (!AUDIO_ALLOWED_MIME_PREFIXES.some((prefix) => mimeType.startsWith(prefix))) {
        res.status(415).json({ success: false, error: "unsupported audio mime type" });
        return;
      }
      if (!audioState.live.active) {
        res.status(409).json({ success: false, error: "live audio session not active" });
        return;
      }

      // Broadcast the audio chunk over WebSocket so the connected drone (or any
      // on-board listener subscribed to the audio_chunk channel) plays it.
      deps.broadcast("audio_chunk", {
        droneId: targetDroneId,
        mimeType: mimeTypeRaw,
        chunk: chunkBase64,
        size: sizeBytes,
        ts: Date.now(),
      });

      // Best-effort: log occasional samples for diagnostics; do NOT persist raw audio.
      if (Math.random() < 0.02) {
        console.log(
          `[audio/stream] forwarded ${sizeBytes}B (${mimeTypeRaw}) → ${targetDroneId || "broadcast"}`,
        );
      }

      res.json({ success: true, forwarded: sizeBytes });
    } catch (e: any) {
      res.status(500).json({ success: false, error: e?.message || "stream failed" });
    }
  });

  app.get("/api/audio/drone-mic", async (_req, res) => {
    res.json({ success: true, droneMic: audioState.droneMic });
  });

  app.post("/api/audio/drone-mic", async (req, res) => {
    const enabled = typeof req.body?.enabled === "boolean" ? req.body.enabled : audioState.droneMic.enabled;
    const listening = typeof req.body?.listening === "boolean" ? req.body.listening : audioState.droneMic.listening;
    const volume = typeof req.body?.volume === "number"
      ? Math.max(0, Math.min(100, Math.round(req.body.volume)))
      : audioState.droneMic.volume;

    audioState.droneMic = {
      enabled,
      listening: enabled ? listening : false,
      volume,
      updatedAt: new Date().toISOString(),
    };

    deps.broadcast("audio_drone_mic", { ...audioState.droneMic });
    scheduleRuntimeStatePersist();
    void syncCloudDocument("audio_state", "drone_mic", audioState.droneMic, { session: requestSession(req), visibility: "admin" }).catch(logCloudErr);
    res.json({ success: true, droneMic: audioState.droneMic });
  });
}
