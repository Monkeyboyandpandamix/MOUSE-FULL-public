import path from "path";
import { mkdirSync, writeFileSync, rmSync } from "fs";
import { randomBytes } from "crypto";
import type { ChildProcess } from "child_process";
import { z } from "zod";
import { safeSpawn } from "../bridge";
import { validateConnectionString, ConnectionStringError, connectionIdentity } from "../mavlinkConnection";
import { resolveDataDir } from "../dataDir";
import { maxTakeoffAltitudeM } from "./takeoffLimits";
import { CompanionConfigError, CompanionTlsError, companionHttp, parseCompanionTarget, type CompanionTarget } from "./companionTransport";

/**
 * AI target following (people / vehicles). The flight logic lives in
 * scripts/companion/follow (Python): camera -> detector -> tracker ->
 * geolocation -> GUIDED setpoints with an operator leash, geofence and
 * pilot-override checks. This service only starts, stops and watches it.
 *
 *  - ground mode: the server spawns `follow run` (safeSpawn, validated argv)
 *    on its own MAVLink link and reads JSON status lines from it.
 *  - companion mode: the program already runs onboard (`follow serve`); the
 *    server talks to its HTTPS control port at MOUSE_FOLLOW_COMPANION_URL with
 *    the bearer token MOUSE_FOLLOW_TOKEN, pinning the companion's certificate
 *    (MOUSE_FOLLOW_COMPANION_CERT_SHA256 or MOUSE_FOLLOW_COMPANION_CA; see
 *    companionTransport.ts). Plain http only to 127.0.0.1 / [::1]. The URL
 *    comes only from the environment.
 *
 * Status is broadcast to clients as `follow_status`.
 */

type Broadcast = (type: string, data: unknown) => void;
// One interpreter for every bridge (server/pythonEnv.ts); "python3" on PATH may lack pymavlink.
import { PYTHON_EXEC } from "../pythonEnv";
const FOLLOW_DIR = () => path.resolve(process.cwd(), "scripts", "companion", "follow");

export class FollowError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

const NETWORK_CAMERA = /^(rtsp|rtsps|http|https|udp|rtp|tcp|srt):\/\/[^\s]+$/i;
const SINK = /\b([a-z0-9_]*sink)\b/gi;

/** Same rules as scripts/companion/follow/camera.py validate_source. */
export function validateCameraSource(src: string): string {
  const s = String(src ?? "").trim();
  if (!s || s.length > 1024 || /[\x00-\x1f]/.test(s)) throw new FollowError("invalid camera source");
  if (s === "synthetic" || /^\d{1,2}$/.test(s) || /^\/dev\/video\d{1,2}$/.test(s) || NETWORK_CAMERA.test(s)) return s;
  if (/^gst:/i.test(s)) {
    const sinks = new Set(Array.from(s.slice(4).matchAll(SINK)).map((m) => m[1].toLowerCase()));
    if (sinks.size === 1 && sinks.has("appsink")) return s;
    throw new FollowError("a GStreamer pipeline must end in appsink and use no other sink");
  }
  throw new FollowError("unsupported camera source (index, /dev/videoN, stream URL or gst:<pipeline ! appsink>)");
}

const modelName = z
  .string()
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "model must be a file name (no directories)");

export const followStartSchema = z
  .object({
    connectionString: z.string().max(256).optional().default(""),
    droneId: z.string().max(128).optional(),
    mode: z.enum(["ground", "companion"]).default("ground"),
    camera: z
      .object({
        source: z.string().max(1024).default("0"),
        hfovDeg: z.coerce.number().min(10).max(170).default(78),
        vfovDeg: z.coerce.number().min(5).max(170).optional(),
        pitchDeg: z.coerce.number().min(-90).max(30).default(-45),
        gimbal: z.enum(["auto", "v2", "mount", "none"]).default("auto"),
        width: z.coerce.number().int().min(64).max(7680).optional(),
        height: z.coerce.number().int().min(64).max(4320).optional(),
      })
      .prefault({}),
    detector: z
      .object({
        backend: z.enum(["auto", "ultralytics", "onnxruntime", "opencv", "tflite", "sim"]).default("auto"),
        model: modelName.optional(),
        confidence: z.coerce.number().min(0.05).max(0.99).default(0.35),
      })
      .prefault({}),
    target: z
      .object({
        class: z.string().regex(/^[a-z][a-z ]{0,30}$/).default("any"),
        trackId: z.coerce.number().int().min(1).max(1e9).optional(),
      })
      .prefault({}),
    standoffM: z.coerce.number().min(5).max(100).default(12),
    heightM: z.coerce.number().min(5).max(500).default(15),
    maxSpeedMps: z.coerce.number().min(0.5).max(15).default(6),
    leash: z
      .object({
        maxDistanceM: z.coerce.number().min(20).max(1000).default(300),
        maxAltitudeM: z.coerce.number().min(5).max(500).default(100),
        operatorLat: z.coerce.number().min(-90).max(90).optional(),
        operatorLon: z.coerce.number().min(-180).max(180).optional(),
      })
      .prefault({}),
    lostTimeoutS: z.coerce.number().min(0.2).max(10).default(1.5),
    lostHoldS: z.coerce.number().min(0).max(60).default(5),
    searchS: z.coerce.number().min(0).max(120).default(10),
    // hover (owner decision 2026-12-07): when the target is lost, hold position
    // and keep looking until the same target is seen again (docs/FOLLOW.md).
    lostAction: z.enum(["hover", "rtl", "land", "loiter", "hold"]).default("hover"),
    // Video lost while following (owner decision 2026-12-08): hover, then RTL
    // after this many seconds unless the pilot/operator acts or the video returns.
    videoLostRtlS: z.coerce.number().min(5).max(3600).default(300),
    simTarget: z
      .object({
        start_n: z.number().min(-500).max(500).optional(),
        start_e: z.number().min(-500).max(500).optional(),
        heading_deg: z.number().min(-360).max(360).optional(),
        speed_mps: z.number().min(0).max(30).optional(),
        turn_rate_dps: z.number().min(-90).max(90).optional(),
        label: z.enum(["person", "car", "truck"]).optional(),
        start_after_s: z.number().min(0).max(600).optional(),
        vanish_after_s: z.number().min(0).max(3600).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export type FollowStartRequest = z.infer<typeof followStartSchema>;

export interface FollowSessionStatus {
  sessionId: string;
  mode: "ground" | "companion";
  connectionString: string;
  droneId?: string;
  startedBy: { userId: string; name?: string };
  startedAt: number;
  running: boolean;
  state: string;
  reason?: string;
  last: any;
}

/** Extra checks that need more than the schema; returns the normalized connection string. */
export function checkFollowRequest(req: FollowStartRequest, env: NodeJS.ProcessEnv = process.env): string {
  const max = maxTakeoffAltitudeM(env);
  if (req.leash.maxAltitudeM > max) {
    throw new FollowError(`leash altitude ${req.leash.maxAltitudeM} m is above the ${max} m limit (MOUSE_MAX_TAKEOFF_ALT_M)`);
  }
  if (req.heightM > req.leash.maxAltitudeM) throw new FollowError("follow height is above the leash altitude");
  if ((req.leash.operatorLat == null) !== (req.leash.operatorLon == null)) {
    throw new FollowError("operatorLat and operatorLon must be given together");
  }
  const sim = req.detector.backend === "sim";
  if (sim !== (req.camera.source === "synthetic") || sim !== Boolean(req.simTarget)) {
    throw new FollowError("the sim detector needs camera.source 'synthetic' and simTarget (and only then)");
  }
  validateCameraSource(req.camera.source);
  if (!sim && !req.detector.model) throw new FollowError("detector.model is required (a file name in the model directory)");
  if (req.mode === "companion") return "";
  try {
    return validateConnectionString(req.connectionString);
  } catch (err) {
    throw new FollowError(err instanceof ConnectionStringError ? err.message : "invalid connectionString");
  }
}

function modelDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.resolve(env.MOUSE_FOLLOW_MODEL_DIR || path.join(resolveDataDir(), "models"));
}

/** argv for `follow run` (ground mode). Everything is validated before it gets here. */
export function buildFollowArgs(req: FollowStartRequest, conn: string, fenceFile: string | null, env: NodeJS.ProcessEnv = process.env): string[] {
  const a: string[] = [FOLLOW_DIR(), "run", "--connection", conn, "--mode", "ground"];
  const add = (flag: string, v: unknown) => {
    if (v !== undefined && v !== null && v !== "") a.push(flag, String(v));
  };
  add("--camera", req.camera.source);
  add("--hfov", req.camera.hfovDeg);
  add("--vfov", req.camera.vfovDeg);
  add("--camera-pitch", req.camera.pitchDeg);
  add("--gimbal", req.camera.gimbal);
  add("--width", req.camera.width);
  add("--height-px", req.camera.height);
  add("--detector", req.detector.backend);
  if (req.detector.model) add("--model", path.join(modelDir(env), req.detector.model));
  add("--conf", req.detector.confidence);
  add("--target-class", req.target.class);
  add("--target-id", req.target.trackId);
  add("--standoff", req.standoffM);
  add("--follow-height", req.heightM);
  add("--max-speed", req.maxSpeedMps);
  add("--leash-distance", req.leash.maxDistanceM);
  add("--leash-altitude", req.leash.maxAltitudeM);
  add("--operator-lat", req.leash.operatorLat);
  add("--operator-lon", req.leash.operatorLon);
  add("--occlusion-s", req.lostTimeoutS);
  add("--lost-hold-s", req.lostHoldS);
  add("--search-s", req.searchS);
  add("--lost-action", req.lostAction);
  add("--video-lost-rtl-s", req.videoLostRtlS);
  if (req.simTarget) add("--sim-target", JSON.stringify(req.simTarget));
  if (fenceFile) add("--fence-file", fenceFile);
  return a;
}

/** The companion /start body (field names of follow/app.py START_KEYS). */
export function buildCompanionStartBody(req: FollowStartRequest, fence: unknown[] | null): Record<string, unknown> {
  const body: Record<string, unknown> = {
    camera: req.camera.source, hfov: req.camera.hfovDeg, vfov: req.camera.vfovDeg, cameraPitch: req.camera.pitchDeg,
    gimbal: req.camera.gimbal, width: req.camera.width, heightPx: req.camera.height, detector: req.detector.backend,
    model: req.detector.model, conf: req.detector.confidence, targetClass: req.target.class, targetId: req.target.trackId,
    standoff: req.standoffM, followHeight: req.heightM, maxSpeed: req.maxSpeedMps, leashDistance: req.leash.maxDistanceM,
    leashAltitude: req.leash.maxAltitudeM, operatorLat: req.leash.operatorLat, operatorLon: req.leash.operatorLon,
    occlusionS: req.lostTimeoutS, lostHoldS: req.lostHoldS, searchS: req.searchS, lostAction: req.lostAction,
    videoLostRtlS: req.videoLostRtlS,
    simTarget: req.simTarget,
  };
  for (const k of Object.keys(body)) if (body[k] === undefined) delete body[k];
  if (fence && fence.length) body.fence = fence;
  return body;
}

// ------------------------------------------------------------------ sessions

interface GroundSession extends FollowSessionStatus {
  child: ChildProcess | null;
  fenceFile: string | null;
  key: string;
}

const sessions = new Map<string, GroundSession>();
let companionSession: FollowSessionStatus | null = null;
let companionPoll: NodeJS.Timeout | null = null;

type Spawn = typeof safeSpawn;
let spawnImpl: Spawn = safeSpawn;
type Transport = typeof companionHttp;
let transportImpl: Transport = companionHttp;
export function __setFollowDepsForTests(d: { spawn?: Spawn | null; transport?: Transport | null }): void {
  if ("spawn" in d) spawnImpl = d.spawn ?? safeSpawn;
  if ("transport" in d) transportImpl = d.transport ?? companionHttp;
}

function publicStatus(s: FollowSessionStatus): FollowSessionStatus {
  const { sessionId, mode, connectionString, droneId, startedBy, startedAt, running, state, reason, last } = s;
  return { sessionId, mode, connectionString, droneId, startedBy, startedAt, running, state, reason, last };
}

export function listFollowSessions(): FollowSessionStatus[] {
  const out: FollowSessionStatus[] = Array.from(sessions.values()).map(publicStatus);
  if (companionSession) out.push(publicStatus(companionSession));
  return out;
}

export function followSessionFor(connectionString: string): FollowSessionStatus | null {
  const key = connectionIdentity(connectionString);
  const s = key ? sessions.get(key) : undefined;
  return s ? publicStatus(s) : null;
}

export function startGroundFollow(opts: {
  req: FollowStartRequest;
  connectionString: string;
  fence: unknown[] | null;
  user: { userId: string; name?: string };
  broadcast: Broadcast;
}): FollowSessionStatus {
  const { req, connectionString, fence, user, broadcast } = opts;
  const key = connectionIdentity(connectionString) || connectionString;
  const existing = sessions.get(key);
  if (existing?.running) throw new FollowError("already following on this link", 409);
  const sessionId = randomBytes(8).toString("hex");
  let fenceFile: string | null = null;
  if (fence && fence.length) {
    const dir = path.join(resolveDataDir(), "follow");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    fenceFile = path.join(dir, `fence-${sessionId}.json`);
    writeFileSync(fenceFile, JSON.stringify(fence), { mode: 0o600 });
  }
  const args = buildFollowArgs(req, connectionString, fenceFile);
  const s: GroundSession = {
    sessionId, mode: "ground", connectionString, droneId: req.droneId, startedBy: user, startedAt: Date.now(),
    running: true, state: "starting", last: null, child: null, fenceFile, key,
  };
  sessions.set(key, s);
  const child = spawnImpl(PYTHON_EXEC, args, { stdio: ["pipe", "pipe", "pipe"] });
  s.child = child;
  let buf = "";
  let errTail = "";
  child.stdout?.on("data", (d: Buffer) => {
    buf += d.toString();
    if (buf.length > 1_000_000) buf = buf.slice(-100_000);
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        if (msg?.type === "status") {
          s.state = String(msg.state || s.state);
          s.reason = msg.reason ? String(msg.reason) : undefined;
          s.last = msg;
          broadcast("follow_status", { ...publicStatus(s) });
        } else if (msg?.type === "error" || msg?.success === false) {
          s.reason = String(msg.error || "error").slice(0, 300);
        }
      } catch {
        /* not JSON */
      }
    }
  });
  child.stderr?.on("data", (d: Buffer) => {
    errTail = (errTail + d.toString()).slice(-2000);
  });
  child.on("close", (code) => {
    s.running = false;
    s.child = null;
    if (!["stopped", "returning"].includes(s.state)) {
      s.state = "stopped";
      if (errTail && code !== 0) console.warn(`[follow] process exited ${code}: ${errTail.slice(-300)}`);
      s.reason = s.reason || (code === 0 ? "exited" : `exited_${code}`);
    }
    if (s.fenceFile) rmSync(s.fenceFile, { force: true });
    broadcast("follow_status", { ...publicStatus(s) });
  });
  broadcast("follow_status", { ...publicStatus(s) });
  return publicStatus(s);
}

/** Ask the ground follow process to stop (it leaves the vehicle holding in GUIDED). */
export function stopGroundFollow(connectionString: string, reason = "operator"): boolean {
  const key = connectionIdentity(connectionString) || connectionString;
  const s = sessions.get(key);
  if (!s?.child || !s.running) return false;
  const child = s.child;
  try {
    child.stdin?.write(JSON.stringify({ cmd: "stop" }) + "\n");
  } catch {
    /* EPIPE handled by safeSpawn */
  }
  s.reason = reason;
  const term = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  }, 3000);
  const kill = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }, 8000);
  term.unref?.();
  kill.unref?.();
  return true;
}

/**
 * Stop any follow loop on this link: used when another safety action takes the
 * vehicle (geofence RTL/LAND/hold, abort). The follow program would also stop
 * by itself on the mode change; this makes it immediate.
 */
export function preemptFollow(connectionString: string, reason: string): void {
  stopGroundFollow(connectionString, reason);
}

export interface Px4OffboardLossResult {
  success: boolean;
  previous?: number;
  value?: number;
  valueName?: string;
  changed?: boolean;
  error?: string;
}

/**
 * PX4: set COM_OBL_RC_ACT (offboard-loss action) to Hold (5) on a disarmed
 * vehicle and read it back (owner decision 2026-12-08: offered as one click
 * when follow is refused for it; nothing changes without that click). Runs
 * `follow px4-offboard-loss-hold`, which refuses unless the vehicle's
 * heartbeat says PX4 and disarmed.
 */
export function setPx4OffboardLossHold(connectionString: string, timeoutS = 8): Promise<Px4OffboardLossResult> {
  let conn: string;
  try {
    conn = validateConnectionString(connectionString);
  } catch (err) {
    return Promise.reject(new FollowError(err instanceof ConnectionStringError ? err.message : "invalid connectionString"));
  }
  if (followSessionFor(conn)?.running) return Promise.reject(new FollowError("follow is running on this link", 409));
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawnImpl(PYTHON_EXEC, [FOLLOW_DIR(), "px4-offboard-loss-hold", "--connection", conn, "--timeout", String(timeoutS)], {
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err: any) {
      resolve({ success: false, error: err?.message || "spawn failed" });
      return;
    }
    let out = "";
    let settled = false;
    const finish = (r: Px4OffboardLossResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({ success: false, error: "timed out" });
    }, (timeoutS + 10) * 1000);
    child.stdout?.on("data", (d: Buffer) => (out += d.toString()));
    child.on("error", (err: any) => finish({ success: false, error: err?.message || "spawn error" }));
    child.on("close", () => {
      const line = out.trim().split("\n").pop() || "";
      try {
        const p = JSON.parse(line);
        const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
        finish({
          success: p?.success === true && num(p.value) === 5,
          previous: num(p.previous),
          value: num(p.value),
          valueName: typeof p.valueName === "string" ? p.valueName : undefined,
          changed: typeof p.changed === "boolean" ? p.changed : undefined,
          error: p?.success === true ? (num(p.value) === 5 ? undefined : "read-back is not Hold") : String(p?.error || "failed").slice(0, 300),
        });
      } catch {
        finish({ success: false, error: "invalid response from the follow program" });
      }
    });
  });
}

export function selectGroundTarget(connectionString: string, sel: { trackId?: number; x?: number; y?: number }): boolean {
  const key = connectionIdentity(connectionString) || connectionString;
  const s = sessions.get(key);
  if (!s?.child || !s.running) return false;
  s.child.stdin?.write(JSON.stringify({ cmd: "select", ...sel }) + "\n");
  return true;
}

export function stopAllFollow(): void {
  for (const s of Array.from(sessions.values())) if (s.running) stopGroundFollow(s.connectionString, "server_shutdown");
  if (companionPoll) clearInterval(companionPoll);
  companionPoll = null;
}

// ----------------------------------------------------------------- companion

export function companionConfig(env: NodeJS.ProcessEnv = process.env): { target: CompanionTarget; token: string } {
  let target: CompanionTarget;
  try {
    target = parseCompanionTarget(env);
  } catch (err) {
    throw new FollowError(err instanceof CompanionConfigError ? err.message : "invalid companion configuration", 503);
  }
  const token = String(env.MOUSE_FOLLOW_TOKEN || "");
  if (token.length < 24) throw new FollowError("MOUSE_FOLLOW_TOKEN must be at least 24 characters", 503);
  return { target, token };
}

export async function companionRequest(method: "GET" | "POST", p: "/status" | "/start" | "/stop" | "/select", body?: unknown): Promise<{ status: number; json: any }> {
  const { target, token } = companionConfig();
  try {
    const res = await transportImpl(target, {
      method,
      path: p,
      headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      timeoutMs: 5000,
    });
    let json: any = null;
    try {
      json = JSON.parse(res.text);
    } catch {
      json = null;
    }
    return { status: res.status, json };
  } catch (err: any) {
    if (err instanceof CompanionTlsError || err instanceof CompanionConfigError) throw new FollowError(err.message, 502);
    throw new FollowError(`companion unreachable: ${err?.name === "AbortError" ? "timeout" : "connection failed"}`, 502);
  }
}

export async function startCompanionFollow(opts: {
  req: FollowStartRequest;
  fence: unknown[] | null;
  user: { userId: string; name?: string };
  broadcast: Broadcast;
}): Promise<FollowSessionStatus> {
  const r = await companionRequest("POST", "/start", buildCompanionStartBody(opts.req, opts.fence));
  if (r.status !== 200 || r.json?.success !== true) {
    throw new FollowError(String(r.json?.error || `companion refused (${r.status})`), r.status === 409 ? 409 : 502);
  }
  companionSession = {
    sessionId: randomBytes(8).toString("hex"), mode: "companion", connectionString: "", droneId: opts.req.droneId,
    startedBy: opts.user, startedAt: Date.now(), running: true, state: "starting", last: null,
  };
  if (companionPoll) clearInterval(companionPoll);
  companionPoll = setInterval(() => {
    companionRequest("GET", "/status")
      .then((st) => {
        if (!companionSession) return;
        const last = st.json?.status ?? null;
        companionSession.last = last;
        companionSession.state = String(last?.state || companionSession.state);
        companionSession.reason = last?.reason;
        companionSession.running = Boolean(st.json?.running);
        opts.broadcast("follow_status", publicStatus(companionSession));
        if (!companionSession.running && companionPoll) {
          clearInterval(companionPoll);
          companionPoll = null;
        }
      })
      .catch(() => {
        // The onboard program keeps flying (and enforcing its own limits) without us.
        if (companionSession) opts.broadcast("follow_status", { ...publicStatus(companionSession), linkError: "companion unreachable" });
      });
  }, 1000);
  companionPoll.unref?.();
  return publicStatus(companionSession);
}
