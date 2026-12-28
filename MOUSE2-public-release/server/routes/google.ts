// Routes moved out of server/routes.ts (registerRoutes) by script/extract-routes.ts.
import type { Express } from "express";
import { largeJsonBody } from "../largeBodyRoutes";
import { storage } from "../storage";
import { syncDataToSheets,getOrCreateBackupSpreadsheet,getSpreadsheetUrl } from "../googleSheets";
import { uploadFileToDrive,listDriveFiles,checkDriveConnection,deleteFileFromDrive } from "../googleDrive";
import { bearerMatches } from "../redact";
import {
getAuthUrl,
handleOAuthCallback,
checkConnectionStatus,
getAllAccounts,
switchAccount,
removeAccount,
isOAuthConfigured
} from "../googleAuth";
import {
requestSession
} from "../routes/middleware";
import { oauthStateStore, DATA_DIR } from "./shared";
import type { RouteDeps } from "./deps";

export function registerGoogleRoutes(app: Express, deps: RouteDeps): void {
  // Google Sheets Backup API
  app.post("/api/backup/google-sheets", async (req, res) => {
    try {
      const missions = await storage.getAllMissions();
      const waypoints: any[] = [];
      for (const mission of missions) {
        const missionWaypoints = await storage.getWaypointsByMission(mission.id);
        waypoints.push(...missionWaypoints);
      }
      const flightLogs = await storage.getRecentFlightLogs(1000);
      
      const result = await syncDataToSheets({
        missions,
        waypoints,
        flightLogs,
      });

      res.json({
        success: true,
        spreadsheetUrl: getSpreadsheetUrl(result.spreadsheetId),
        syncedTables: result.syncedTables,
      });
    } catch (error: any) {
      console.error("Google Sheets backup error:", error);
      res.status(500).json({ 
        error: "Failed to backup to Google Sheets",
        message: error.message 
      });
    }
  });

  app.get("/api/backup/google-sheets/status", async (req, res) => {
    try {
      const spreadsheetId = await getOrCreateBackupSpreadsheet();
      res.json({
        connected: true,
        spreadsheetUrl: getSpreadsheetUrl(spreadsheetId),
      });
    } catch (error: any) {
      res.json({
        connected: false,
        error: error.message,
      });
    }
  });

  // GUI Config Backup API - backs up tabs, panels, widgets, and theme
  app.post("/api/backup/gui-config", async (req, res) => {
    try {
      const { tabs, panels, widgets, theme } = req.body;
      
      const result = await syncDataToSheets({
        guiConfig: { tabs, panels, widgets, theme }
      });

      res.json({
        success: true,
        spreadsheetUrl: getSpreadsheetUrl(result.spreadsheetId),
        syncedTables: result.syncedTables,
      });
    } catch (error: any) {
      console.error("GUI Config backup error:", error);
      res.status(500).json({ 
        error: "Failed to backup GUI configuration",
        message: error.message 
      });
    }
  });

  // Google Drive File Storage API
  app.get("/api/drive/status", async (req, res) => {
    try {
      const status = await checkDriveConnection();
      res.json(status);
    } catch (error: any) {
      res.json({ connected: false, error: error.message });
    }
  });

  app.get("/api/drive/files", async (req, res) => {
    try {
      const { sessionId, sessionName } = req.query;
      const result = await listDriveFiles(
        sessionId as string | undefined,
        sessionName as string | undefined
      );
      res.json(result);
    } catch (error: any) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  app.post("/api/drive/upload", largeJsonBody("/api/drive/upload"), async (req, res) => {
    try {
      const { fileName, mimeType, sessionId, sessionName, data } = req.body;
      
      if (!fileName || !data) {
        return res.status(400).json({ success: false, error: "Missing fileName or data" });
      }
      const session = requestSession(req);
      const buffer = Buffer.from(data, 'base64');
      const cloudResult = await deps.ingestMediaToCloudOrBacklog({
        fileName,
        mimeType: mimeType || "application/octet-stream",
        bytes: buffer,
        sessionId: sessionId || null,
        session,
        createAsset: false,
      });

      if (cloudResult.uploaded) {
        return res.json({
          success: true,
          provider: "firebase-storage",
          fileId: null,
          webViewLink: cloudResult.cloudPath,
          pending: false,
          storagePath: cloudResult.cloudPath,
        });
      }

      // Compatibility fallback: still attempt Google Drive if configured.
      let driveError = "Google Drive upload failed";
      try {
        const result = await uploadFileToDrive(
          buffer,
          fileName,
          mimeType || 'application/octet-stream',
          sessionId,
          sessionName
        );
        if (result?.success === true) {
          return res.json({
            ...result,
            provider: "google-drive",
            pending: false,
          });
        }
        driveError = (result as any)?.error || driveError;
      } catch (err: any) {
        driveError = err?.message || driveError;
      }
      // Neither cloud storage nor Drive took it. uploadFileToDrive reports a
      // failure instead of throwing, so this fallback used to be unreachable and
      // the copy saved locally was never queued. Queue it for the media backlog
      // sync, which retries the cloud upload.
      if (!cloudResult.localFilePath) {
        return res.status(502).json({ success: false, pending: false, error: driveError });
      }
      const asset = await deps.queueLocalMedia({
        fileName,
        mimeType: mimeType || "application/octet-stream",
        size: buffer.byteLength,
        localFilePath: cloudResult.localFilePath,
        sessionId: sessionId || null,
        session,
        error: `${(cloudResult as any).error || "Cloud unavailable"}; ${driveError}`,
      });
      return res.json({
        success: true,
        provider: "local-backlog",
        pending: true,
        mediaAssetId: asset.id,
        localPath: cloudResult.localFilePath,
        storagePath: cloudResult.localFilePath,
        webViewLink: null,
      });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  app.delete("/api/drive/files/:fileId", async (req, res) => {
    try {
      const result = await deleteFileFromDrive(req.params.fileId);
      res.json(result);
    } catch (error: any) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  // Google OAuth API for standalone account management
  app.get("/api/google/status", async (req, res) => {
    try {
      const status = await checkConnectionStatus();
      res.json(status);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.get("/api/google/auth-url", (req, res) => {
    const session = requestSession(req);
    if (!session) {
      return res.status(401).json({ error: "Authentication required" });
    }
    const result = getAuthUrl();
    if ('error' in result) {
      res.status(400).json({ error: result.error });
    } else {
      const now = Date.now();
      oauthStateStore.forEach((meta, state) => {
        if (now - meta.createdAt > 10 * 60 * 1000) {
          oauthStateStore.delete(state);
        }
      });
      oauthStateStore.set(result.state, { createdAt: now, userId: session.userId });
      res.json(result);
    }
  });

  app.get("/api/google/callback", async (req, res) => {
    const code = req.query.code as string;
    const state = String(req.query.state || "").trim();
    if (!code) {
      return res.status(400).send('Authorization code missing');
    }
    if (!state) {
      return res.status(400).send('OAuth state missing');
    }
    const stateMeta = oauthStateStore.get(state);
    const stateValid = Boolean(stateMeta && Date.now() - stateMeta.createdAt <= 10 * 60 * 1000);
    oauthStateStore.delete(state);
    if (!stateValid) {
      return res.status(400).send('Invalid or expired OAuth state');
    }
    
    const result = await handleOAuthCallback(code);
    
    if (result.success) {
      // Redirect back to settings with success message
      res.redirect('/?google_auth=success');
    } else {
      res.redirect(`/?google_auth=error&message=${encodeURIComponent(result.error || 'Unknown error')}`);
    }
  });

  app.get("/api/google/accounts", (req, res) => {
    const accounts = getAllAccounts();
    res.json(accounts);
  });

  app.post("/api/google/switch", (req, res) => {
    const { accountId } = req.body;
    if (!accountId) {
      return res.status(400).json({ error: 'Account ID required' });
    }
    const success = switchAccount(accountId);
    if (success) {
      res.json({ success: true });
    } else {
      res.status(404).json({ error: 'Account not found' });
    }
  });

  app.delete("/api/google/accounts/:id", (req, res) => {
    const success = removeAccount(req.params.id);
    if (success) {
      res.json({ success: true });
    } else {
      res.status(404).json({ error: 'Account not found' });
    }
  });

  app.get("/api/google/configured", (req, res) => {
    res.json({ configured: isOAuthConfigured() });
  });

  // Diagnostic endpoint to verify Google integrations
  // Access controlled: dev mode only OR requires ADMIN_API_KEY environment variable
  app.get("/api/integrations/verify", async (req, res) => {
    const isDev = process.env.NODE_ENV === 'development';
    
    // In production, require ADMIN_API_KEY environment variable
    if (!isDev) {
      const adminKey = process.env.ADMIN_API_KEY;
      if (!adminKey) {
        return res.status(503).json({ error: "Diagnostic endpoint disabled - ADMIN_API_KEY not configured" });
      }
      
      if (!bearerMatches(req.headers.authorization, adminKey)) {
        return res.status(401).json({ error: "Unauthorized - valid admin key required" });
      }
    }
    
    const results: any = { driveConnected: false, sheetsConnected: false };
    
    try {
      const driveStatus = await checkDriveConnection();
      results.driveConnected = driveStatus.connected;
    } catch (e: any) {
      results.driveError = "Connection failed";
    }
    
    try {
      await getOrCreateBackupSpreadsheet();
      results.sheetsConnected = true;
    } catch (e: any) {
      results.sheetsError = "Connection failed";
    }
    
    const fs = await import('fs');
    const dataDir = DATA_DIR;
    results.localDataFilesCount = 0;
    try {
      if (fs.existsSync(dataDir)) {
        results.localDataFilesCount = fs.readdirSync(dataDir).length;
      }
    } catch (e) {}
    
    res.json({
      success: results.driveConnected || results.sheetsConnected,
      ...results
    });
  });
}
