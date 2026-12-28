// Link share (RI-S5b): let several programs use one exclusive vehicle link.
// See server/services/linkShare.ts.
import type { Express, Request } from "express";
import { requestSession } from "./middleware";
import { LinkShareError, linkShareStatus, startLinkShare, stopLinkShare } from "../services/linkShare";
import type { RouteDeps } from "./deps";

function actorOf(req: Request): string {
  const s = requestSession(req);
  return s ? `${s.name || s.userId} (${s.userId})` : "unknown";
}

export function registerLinkShareRoutes(app: Express, deps: RouteDeps): void {
  app.get("/api/mavlink/link-share", (_req, res) => {
    res.json({ success: true, shares: linkShareStatus() });
  });

  app.post("/api/mavlink/link-share/start", (req, res) => {
    const conn = req.body?.connectionString;
    if (typeof conn !== "string" || !conn.trim()) return res.status(400).json({ success: false, error: "connectionString is required" });
    try {
      const share = startLinkShare(conn);
      deps.pushDebugEvent("info", "link_share.start", `Link share on port ${share.port} started by ${actorOf(req)}`, { port: share.port });
      res.json({ success: true, share });
    } catch (err) {
      if (err instanceof LinkShareError) return res.status(400).json({ success: false, error: err.message });
      throw err;
    }
  });

  app.post("/api/mavlink/link-share/stop", (req, res) => {
    const conn = req.body?.connectionString;
    if (typeof conn !== "string" || !conn.trim()) return res.status(400).json({ success: false, error: "connectionString is required" });
    const stopped = stopLinkShare(conn);
    if (!stopped) return res.status(404).json({ success: false, error: "No link share for this connection" });
    deps.pushDebugEvent("info", "link_share.stop", `Link share stopped by ${actorOf(req)}`, {});
    res.json({ success: true });
  });
}
