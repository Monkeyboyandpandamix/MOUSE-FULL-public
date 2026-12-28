// Routes moved out of server/routes.ts (registerRoutes) by script/extract-routes.ts.
import type { Express } from "express";
import {
type ServerSession
} from "../sessionStore";
import { terminalCommandPresetService } from "../services/index.js";
import type { RouteDeps } from "./deps";

export function registerTerminalCommandRoutes(app: Express, deps: RouteDeps): void {
  app.get("/api/terminal-commands", async (req: any, res) => {
    const session = req.serverSession as ServerSession | undefined;
    if (!session) return res.status(401).json({ success: false, error: "Authentication required" });
    const preset = terminalCommandPresetService.getPreset(session.userId);
    return res.json({ success: true, commands: preset?.commands ?? [] });
  });

  app.put("/api/terminal-commands", async (req: any, res) => {
    const session = req.serverSession as ServerSession | undefined;
    if (!session) return res.status(401).json({ success: false, error: "Authentication required" });
    const commands = Array.isArray(req.body?.commands) ? req.body.commands : [];
    const preset = terminalCommandPresetService.putPreset(session.userId, commands);
    return res.json({ success: true, commands: preset.commands });
  });
}
