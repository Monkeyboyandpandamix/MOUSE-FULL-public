// Remote link (REMOTE-LINK-1): device enrollment and the outbound relay from a
// drone's companion computer. See docs/REMOTE_LINK.md.
import express, { type Express, type Request, type Response } from "express";
import https from "https";
import { readFileSync } from "fs";
import type { Server } from "http";
import { storage } from "../storage";
import { syncCloudDocument, logCloudErr } from "../cloudSync";
import { requestSession } from "./middleware";
import type { RouteDeps } from "./deps";
import {
  REMOTE_LINK_WS_PATH,
  RemoteLinkStoreError,
  allowAttempt,
  bearerCredential,
  formatEnrollmentCode,
  handleRemoteLinkUpgrade,
  isLimited,
  localConnectionString,
  recordHit,
  remoteLinkHub,
  remoteLinkStore,
  setRemoteLinkTrustFn,
  startRemoteLinkListeners,
  transportAllowed,
  noticeRotationIfDue,
} from "../remoteLink";
import {
  PolicyError,
  SHORT_CODE_TTL_MIN,
  devicePolicyStatus,
  maxCredentialAgeMs,
  remoteLinkPolicy,
  remoteLinkPolicyStore,
  CREDENTIAL_ROTATE_AFTER_MS,
  CREDENTIAL_GRACE_MS,
} from "../remoteLink/policy";
import { startFailsafeChecker, failsafeChecker } from "../remoteLink/policyChecker";

/** Enrollment attempts per address per minute (any outcome). */
export const ENROLL_PER_IP_PER_MIN = 5;
/** Failed enrollments per minute from all addresses together. */
export const ENROLL_FAILURES_PER_MIN = 30;

const ID = /^[0-9a-f]{16}$/;

function actorOf(req: Request): string {
  const s = requestSession(req);
  return s ? `${s.name || s.userId} (${s.userId})` : "unknown";
}

function clientInfo(req: Request): { address: string; secure: boolean } {
  return { address: String(req.ip || req.socket?.remoteAddress || "unknown"), secure: Boolean(req.secure) };
}

function tooMany(res: Response, message: string) {
  res.setHeader("Retry-After", "60");
  return res.status(429).json({ success: false, error: message });
}

/** Routes a companion calls (no session; TLS unless local). Mounted on the main app and on the optional TLS listener. */
function registerDeviceRoutes(app: Express, deps: Pick<RouteDeps, "broadcast">): void {
  app.post("/api/remote-link/enroll", async (req: Request, res: Response) => {
    const info = clientInfo(req);
    if (!transportAllowed(info)) return res.status(403).json({ success: false, error: "TLS is required for the remote link" });
    if (isLimited("enroll-fail:*", ENROLL_FAILURES_PER_MIN)) return tooMany(res, "Too many failed enrollments; wait a minute");
    if (!allowAttempt(`enroll:${info.address}`, ENROLL_PER_IP_PER_MIN)) return tooMany(res, "Too many enrollment attempts; wait a minute");
    const code = req.body?.code;
    if (typeof code !== "string" || code.length < 1 || code.length > 64) {
      return res.status(400).json({ success: false, error: "code is required" });
    }
    const deviceName = typeof req.body?.deviceName === "string" ? req.body.deviceName : undefined;
    try {
      const store = remoteLinkStore();
      const result = store.redeemEnrollment(code, { address: info.address, deviceName });
      if (!result) {
        recordHit("enroll-fail:*");
        // Unknown, expired, used and cancelled codes all get the same answer.
        return res.status(401).json({ success: false, error: "Invalid or expired enrollment code" });
      }
      const hub = remoteLinkHub();
      for (const id of result.replaced) await hub.removeDevice(id, "replaced by a new enrollment");
      await hub.ensureDevice(result.device);
      const connectionString = localConnectionString(result.device.localPort);
      const drone = await storage.updateDrone(result.device.droneId, { connectionString });
      if (drone) {
        deps.broadcast("drone_updated", drone);
        void syncCloudDocument("drones", drone.id, drone, { session: null }).catch(logCloudErr);
      }
      res.json({
        success: true,
        deviceId: result.device.id,
        droneId: result.device.droneId,
        credential: result.credential,
        wsPath: REMOTE_LINK_WS_PATH,
      });
    } catch (error: any) {
      if (error instanceof RemoteLinkStoreError) return res.status(error.status).json({ success: false, error: error.message });
      res.status(500).json({ success: false, error: "Enrollment failed" });
    }
  });

  // New credential for the calling device; the old one works until the new one is first used.
  app.post("/api/remote-link/device/rotate", (req: Request, res: Response) => {
    const info = clientInfo(req);
    if (!transportAllowed(info)) return res.status(403).json({ success: false, error: "TLS is required for the remote link" });
    const failKey = `rotate-fail:${info.address}`;
    if (isLimited(failKey, 10)) return tooMany(res, "Too many failed attempts; wait a minute");
    const credential = bearerCredential(req.headers.authorization);
    const store = remoteLinkStore();
    // shortCodes: a credential past 30 days + 7 days of grace cannot rotate itself either.
    const device = credential ? store.authenticate(credential, info.address, { maxCredentialAgeMs: maxCredentialAgeMs() }) : null;
    if (!device) {
      recordHit(failKey);
      return res.status(401).json({ success: false, error: "Invalid device credential" });
    }
    try {
      res.json({ success: true, deviceId: device.id, credential: store.rotate(device.id, info.address) });
    } catch (error: any) {
      if (error instanceof RemoteLinkStoreError) return res.status(error.status).json({ success: false, error: error.message });
      res.status(500).json({ success: false, error: "Rotation failed" });
    }
  });
}

/**
 * Optional dedicated TLS listener for companions (MOUSE_REMOTE_LINK_TLS_PORT,
 * _CERT, _KEY): serves only the device routes and the relay WebSocket, so a
 * drone can reach the server over TLS without a reverse proxy in front.
 */
function startTlsListener(deps: Pick<RouteDeps, "broadcast">, mainServer: Server | null): void {
  const port = Number(process.env.MOUSE_REMOTE_LINK_TLS_PORT || "");
  const certPath = process.env.MOUSE_REMOTE_LINK_TLS_CERT;
  const keyPath = process.env.MOUSE_REMOTE_LINK_TLS_KEY;
  if (!port) return;
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !certPath || !keyPath) {
    console.warn("[remote-link] MOUSE_REMOTE_LINK_TLS_PORT needs MOUSE_REMOTE_LINK_TLS_CERT and MOUSE_REMOTE_LINK_TLS_KEY; TLS listener not started");
    return;
  }
  let cert: Buffer;
  let key: Buffer;
  try {
    cert = readFileSync(certPath);
    key = readFileSync(keyPath);
  } catch (err: any) {
    console.warn(`[remote-link] cannot read the TLS certificate or key: ${err?.code || err?.message}; TLS listener not started`);
    return;
  }
  const sub = express();
  sub.disable("x-powered-by");
  sub.use(express.json({ limit: "8kb" }));
  registerDeviceRoutes(sub, deps);
  sub.use((_req, res) => res.status(404).json({ success: false, error: "Not found" }));
  const server = https.createServer({ cert, key, minVersion: "TLSv1.2" }, sub);
  server.on("upgrade", (req, socket, head) => {
    const pathname = String(req.url || "").split("?")[0];
    if (pathname === REMOTE_LINK_WS_PATH) return handleRemoteLinkUpgrade(req, socket, head);
    socket.destroy();
  });
  const host = process.env.MOUSE_REMOTE_LINK_TLS_HOST || "0.0.0.0";
  server.on("error", (err: any) => console.warn(`[remote-link] TLS listener: ${err?.code || err?.message}`));
  server.listen(port, host, () => console.log(`[remote-link] TLS listener on ${host}:${port}`));
  mainServer?.once("close", () => server.close());
}

export function registerRemoteLinkRoutes(app: Express, deps: RouteDeps, httpServer: Server | null = null): void {
  // The WebSocket upgrade sees raw requests: give it Express's proxy-trust rule.
  setRemoteLinkTrustFn(app.get("trust proxy fn") ?? null);
  const hub = remoteLinkHub();
  hub.on("status", (s) => deps.broadcast("remote_link_status", s));
  void startRemoteLinkListeners().catch((err) => console.warn(`[remote-link] ${err?.message || err}`));

  // REMOTE-LINK-POLICY: the GCS-failsafe checker, and the 30-day rotation reminder
  // for drones that stay connected (a connecting drone is told at once).
  startFailsafeChecker({
    hub,
    devices: () => remoteLinkStore().activeDevices(),
    policy: remoteLinkPolicy,
    onChange: (deviceId, status, prev) => {
      const d = remoteLinkStore().getDevice(deviceId);
      deps.broadcast("remote_link_status", { deviceId, droneId: d?.droneId, policy: { gcsFailsafe: status.state } });
      if (status.state !== prev.state && status.state !== "checking") {
        remoteLinkStore().audit({
          event: status.state === "ok" ? "policy.failsafe_ok" : "policy.failsafe_blocked",
          actor: "server",
          deviceId,
          droneId: d?.droneId,
          detail: status.reason,
        });
      }
    },
  });
  httpServer?.once("close", () => failsafeChecker()?.stop());
  const reminder = setInterval(() => {
    for (const id of hub.connectedDeviceIds()) noticeRotationIfDue(id, "periodic");
  }, 3600_000);
  reminder.unref?.();
  httpServer?.once("close", () => clearInterval(reminder));

  registerDeviceRoutes(app, deps);
  startTlsListener(deps, httpServer);

  // -- admin (system_settings, see middleware.ts) ------------------------------
  app.get("/api/remote-link/devices", async (_req, res) => {
    const store = remoteLinkStore();
    const drones = await storage.getAllDrones().catch(() => []);
    const droneName = new Map(drones.map((d: any) => [String(d.id), String(d.name || d.callsign || d.id)]));
    const policy = remoteLinkPolicy();
    const now = Date.now();
    const devices = store.listDevices().map((d) => ({
      ...d,
      droneName: droneName.get(String(d.droneId)) ?? null,
      connectionString: localConnectionString(d.localPort),
      link: d.revokedAt ? null : hub.status(d.id),
      policy: d.revokedAt ? null : devicePolicyStatus(d, now, policy),
    }));
    res.json({
      success: true,
      policy,
      devices: devices.reverse(),
      enrollments: store.listEnrollments().filter((e) => e.state === "pending").reverse(),
      wsPath: REMOTE_LINK_WS_PATH,
      tlsPort: Number(process.env.MOUSE_REMOTE_LINK_TLS_PORT || "") || null,
    });
  });

  app.post("/api/remote-link/enrollments", async (req: any, res) => {
    const droneId = String(req.body?.droneId ?? "").trim();
    if (!droneId) return res.status(400).json({ success: false, error: "droneId is required" });
    const ttlRaw = req.body?.ttlMinutes;
    const ttlMinutes = ttlRaw === undefined || ttlRaw === null || ttlRaw === "" ? undefined : Number(ttlRaw);
    try {
      const drone = await storage.getDrone(droneId);
      if (!drone) return res.status(404).json({ success: false, error: "Drone not found" });
      // shortCodes: 5 minutes by default and at most; otherwise 15 by default, 60 at most.
      const short = remoteLinkPolicy().shortCodes;
      const { enrollment, code } = remoteLinkStore().createEnrollment({
        droneId,
        deviceName: typeof req.body?.deviceName === "string" ? req.body.deviceName : undefined,
        ttlMinutes,
        createdBy: actorOf(req),
        ...(short ? { defaultTtlMinutes: SHORT_CODE_TTL_MIN, maxTtlMinutes: SHORT_CODE_TTL_MIN } : {}),
      });
      // "secretCode": the request logger redacts keys that look like secrets.
      res.json({ success: true, enrollment, secretCode: formatEnrollmentCode(code) });
    } catch (error: any) {
      if (error instanceof RemoteLinkStoreError) return res.status(error.status).json({ success: false, error: error.message });
      res.status(500).json({ success: false, error: "Could not create the enrollment" });
    }
  });

  app.delete("/api/remote-link/enrollments/:id", (req, res) => {
    const id = String(req.params.id || "");
    if (!ID.test(id)) return res.status(400).json({ success: false, error: "Invalid enrollment id" });
    const e = remoteLinkStore().cancelEnrollment(id, actorOf(req));
    if (!e) return res.status(404).json({ success: false, error: "Enrollment not found" });
    res.json({ success: true, enrollment: e });
  });

  app.post("/api/remote-link/devices/:id/revoke", async (req, res) => {
    const id = String(req.params.id || "");
    if (!ID.test(id)) return res.status(400).json({ success: false, error: "Invalid device id" });
    const reason = typeof req.body?.reason === "string" ? req.body.reason : "";
    const d = remoteLinkStore().revoke(id, actorOf(req), reason);
    if (!d) return res.status(404).json({ success: false, error: "Device not found" });
    await hub.removeDevice(id, "device revoked");
    res.json({ success: true, device: d });
  });

  // REMOTE-LINK-POLICY (owner decision 2026-12-08): three protections, at least one on.
  const policyLimits = {
    shortCodeTtlMinutes: SHORT_CODE_TTL_MIN,
    credentialRotateAfterDays: CREDENTIAL_ROTATE_AFTER_MS / 86_400_000,
    credentialGraceDays: CREDENTIAL_GRACE_MS / 86_400_000,
  };

  app.get("/api/remote-link/policy", (_req, res) => {
    res.json({ success: true, policy: remoteLinkPolicy(), limits: policyLimits });
  });

  app.put("/api/remote-link/policy", (req, res) => {
    const actor = actorOf(req);
    try {
      const { policy, changed } = remoteLinkPolicyStore().update(req.body, actor);
      if (changed.length) {
        remoteLinkStore().audit({
          event: "policy.updated",
          actor,
          detail: changed.map((k) => `${k}=${policy[k] ? "on" : "off"}`).join(", "),
        });
        if (changed.includes("requireGcsFailsafe") && policy.requireGcsFailsafe) failsafeChecker()?.checkConnected("protection turned on");
        deps.broadcast("remote_link_policy", policy);
      }
      res.json({ success: true, policy, changed, limits: policyLimits });
    } catch (error: any) {
      if (error instanceof PolicyError) {
        remoteLinkStore().audit({ event: "policy.update_refused", actor, detail: error.message });
        return res.status(error.status).json({ success: false, error: error.message });
      }
      res.status(500).json({ success: false, error: "Could not save the remote-link policy" });
    }
  });

  app.get("/api/remote-link/audit", (req, res) => {
    const limit = Math.max(1, Math.min(500, Number(req.query.limit) || 100));
    res.json({ success: true, entries: remoteLinkStore().recentAudit(limit) });
  });
}
