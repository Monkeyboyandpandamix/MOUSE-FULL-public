// Routes moved out of server/routes.ts (registerRoutes) by script/extract-routes.ts.
import type { Express } from "express";
import { safeSpawn as spawn } from "../bridge";
import { buildArgv } from "../commandTemplate";
import { ConnectionStringError, validateConnectionString } from "../mavlinkConnection";
import { redactCommand } from "../redact";
import {
  runtimeProcs,
  allowlistShellArg,
  serialPassthroughState,
  rtkNtripState,
  gpsInjectState,
  SIK_MODEM_PROFILES,
  RtkProfile,
  redactRtkProfile,
  redactRtkState,
  readRtkProfiles,
  writeRtkProfiles,
  scheduleRuntimeStatePersist,
} from "./shared";
import type { RouteDeps } from "./deps";
import { getParamVia, setParamVia } from "../hal/vehicleCalls";

// MAVLink parameter ids: up to 16 characters, upper-case letters, digits and "_".
const PARAM_NAME = /^[A-Z0-9_]{1,16}$/;

/** SERIALn port of a SiK request: an integer, clamped to 1..8 as before; null if not an integer. */
function sikSerialPort(raw: unknown): number | null {
  const n = Number(raw || 1);
  return Number.isInteger(n) ? Math.max(1, Math.min(8, n)) : null;
}

/**
 * The parameter writes of a SiK profile request, or an error. Override names
 * must be parameter ids and values finite numbers: a non-numeric value used to
 * reach the bridge as "--value NaN", which Python's float() accepts, so the
 * flight controller was sent a NaN parameter.
 */
function sikParamWrites(selected: Record<string, number>, overridesRaw: unknown): { writes: Record<string, number> } | { error: string } {
  const writes: Record<string, number> = { ...selected };
  const overrides = overridesRaw && typeof overridesRaw === "object" && !Array.isArray(overridesRaw) ? (overridesRaw as Record<string, unknown>) : {};
  for (const [key, value] of Object.entries(overrides)) {
    const name = String(key).trim().toUpperCase();
    if (!PARAM_NAME.test(name)) return { error: `override '${key}' is not a parameter name (1-16 characters A-Z, 0-9, _)` };
    const n = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
    if (!Number.isFinite(n)) return { error: `override ${name} must be a finite number` };
    writes[name] = n;
  }
  return { writes };
}

export function registerMavlinkLinkRoutes(app: Express, deps: RouteDeps): void {
  app.get("/api/mavlink/radio-sik/status", async (req, res) => {
    try {
      const connectionString = String(req.query.connectionString || "").trim();
      const serialPort = sikSerialPort(req.query.serialPort);
      if (!connectionString) return res.status(400).json({ success: false, error: "connectionString is required" });
      if (serialPort === null) return res.status(400).json({ success: false, error: "serialPort must be an integer 1..8" });

      const keys = [
        `SERIAL${serialPort}_PROTOCOL`,
        `SERIAL${serialPort}_BAUD`,
        `SR${serialPort}_RAW_SENS`,
        `SR${serialPort}_EXT_STAT`,
        `SR${serialPort}_RC_CHAN`,
        `SR${serialPort}_POSITION`,
        `SR${serialPort}_EXTRA1`,
        `SR${serialPort}_EXTRA2`,
        `SR${serialPort}_EXTRA3`,
        "TELEM_DELAY",
      ];
      const values: Record<string, number | null> = {};
      for (const key of keys) {
        const result = await getParamVia(connectionString, key, 5);
        values[key] = result.ok ? Number(result.data?.value) : null;
      }
      res.json({ success: true, serialPort, values });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || "Failed to read SiK status" });
    }
  });

  const buildSikProfileParams = (serialPort: number, profile: string) => {
    const baseByProfile: Record<string, Record<string, number>> = {
      long_range: {
        [`SERIAL${serialPort}_PROTOCOL`]: 2,
        [`SERIAL${serialPort}_BAUD`]: 57,
        [`SR${serialPort}_POSITION`]: 2,
        [`SR${serialPort}_EXTRA1`]: 2,
        [`SR${serialPort}_EXTRA2`]: 2,
        [`SR${serialPort}_EXTRA3`]: 2,
        [`SR${serialPort}_RC_CHAN`]: 2,
        "TELEM_DELAY": 0,
      },
      low_latency: {
        [`SERIAL${serialPort}_PROTOCOL`]: 2,
        [`SERIAL${serialPort}_BAUD`]: 115,
        [`SR${serialPort}_POSITION`]: 8,
        [`SR${serialPort}_EXTRA1`]: 8,
        [`SR${serialPort}_EXTRA2`]: 8,
        [`SR${serialPort}_EXTRA3`]: 6,
        [`SR${serialPort}_RC_CHAN`]: 6,
        "TELEM_DELAY": 0,
      },
    };
    return baseByProfile[profile] || null;
  };

  app.post("/api/mavlink/radio-sik/apply", async (req, res) => {
    try {
      const connectionString = String(req.body?.connectionString || "").trim();
      const serialPort = sikSerialPort(req.body?.serialPort);
      const profile = String(req.body?.profile || "long_range").trim().toLowerCase();
      if (!connectionString) return res.status(400).json({ success: false, error: "connectionString is required" });
      if (serialPort === null) return res.status(400).json({ success: false, error: "serialPort must be an integer 1..8" });

      const selected = buildSikProfileParams(serialPort, profile);
      if (!selected) {
        return res.status(400).json({ success: false, error: "profile must be long_range|low_latency" });
      }

      const planned = sikParamWrites(selected, req.body?.overrides);
      if ("error" in planned) return res.status(400).json({ success: false, error: planned.error });
      const merged = planned.writes;

      const applied: any[] = [];
      const failed: any[] = [];
      for (const [key, value] of Object.entries(merged)) {
        const result = await setParamVia(connectionString, String(key).toUpperCase(), Number(value), 6);
        if (result.ok) applied.push({ name: key, value: Number(result.data?.value ?? value) });
        else failed.push({ name: key, value, error: result.error || "set failed" });
      }

      // Success means every write was acknowledged; the panel reported "Applied"
      // even when none was.
      res.json({
        success: failed.length === 0,
        ...(failed.length ? { error: `${failed.length} of ${applied.length + failed.length} parameter writes failed` } : {}),
        serialPort,
        profile,
        applied,
        failed,
      });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || "Failed to apply SiK profile" });
    }
  });

  app.post("/api/mavlink/radio-sik/apply-verify", async (req, res) => {
    try {
      const connectionString = String(req.body?.connectionString || "").trim();
      const serialPort = sikSerialPort(req.body?.serialPort);
      const profile = String(req.body?.profile || "long_range").trim().toLowerCase();
      const verifyDelayMs = Math.max(100, Math.min(5000, Number(req.body?.verifyDelayMs || 700)));
      if (!connectionString) return res.status(400).json({ success: false, error: "connectionString is required" });
      if (serialPort === null) return res.status(400).json({ success: false, error: "serialPort must be an integer 1..8" });
      const selected = buildSikProfileParams(serialPort, profile);
      if (!selected) {
        return res.status(400).json({ success: false, error: "profile must be long_range|low_latency" });
      }

      const planned = sikParamWrites(selected, req.body?.overrides);
      if ("error" in planned) return res.status(400).json({ success: false, error: planned.error });
      const merged = planned.writes;
      const applied: any[] = [];
      const failed: any[] = [];
      for (const [key, value] of Object.entries(merged)) {
        const result = await setParamVia(connectionString, String(key).toUpperCase(), Number(value), 6);
        if (result.ok) applied.push({ name: key, value: Number(result.data?.value ?? value) });
        else failed.push({ name: key, value, error: result.error || "set failed" });
      }

      await new Promise((resolve) => setTimeout(resolve, verifyDelayMs));
      const verified: Record<string, number | null> = {};
      const mismatches: Array<{ name: string; expected: number; actual: number | null }> = [];
      for (const [key, expected] of Object.entries(merged)) {
        const result = await getParamVia(connectionString, key, 5);
        const actual = result.ok ? Number(result.data?.value) : null;
        verified[key] = actual;
        if (actual === null || Math.abs(Number(actual) - Number(expected)) > 0.01) {
          mismatches.push({ name: key, expected: Number(expected), actual });
        }
      }

      res.json({
        success: failed.length === 0,
        ...(failed.length ? { error: `${failed.length} of ${applied.length + failed.length} parameter writes failed` } : {}),
        serialPort,
        profile,
        applied,
        failed,
        verified,
        mismatches,
        verifiedOk: mismatches.length === 0,
      });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || "Failed to apply+verify SiK profile" });
    }
  });

  app.post("/api/mavlink/radio-sik/modem-query", async (req, res) => {
    try {
      const portRaw = String(req.body?.port || "").trim();
      const commandRaw = String(req.body?.command || "ATI").trim();
      if (!portRaw) return res.status(400).json({ success: false, error: "port is required" });
      const port = allowlistShellArg(portRaw, "port");
      const command = allowlistShellArg(commandRaw.replace(/'/g, ""), "cmd");
      const template = process.env.MOUSE_SIK_AT_CMD || "";
      if (!template.trim()) {
        return res.status(503).json({
          success: false,
          error: "MOUSE_SIK_AT_CMD is not configured",
          example: "python3 /opt/mouse/tools/sik_at.py --port {port} --cmd '{cmd}'",
        });
      }
      const argv = buildArgv(template, { port, cmd: command });
      const proc = spawn(argv.file, argv.args, { cwd: process.cwd(), env: process.env });
      let out = "";
      let err = "";
      proc.stdout.on("data", (d: Buffer) => (out += d.toString()));
      proc.stderr.on("data", (d: Buffer) => (err += d.toString()));
      proc.on("close", (code) => {
        res.json({
          success: code === 0,
          port,
          command,
          stdout: out.trim(),
          stderr: err.trim(),
          code,
        });
      });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || "SiK modem query failed" });
    }
  });

  app.get("/api/mavlink/radio-sik/modem-profiles", async (_req, res) => {
    res.json({ success: true, profiles: SIK_MODEM_PROFILES });
  });

  app.post("/api/mavlink/radio-sik/modem-apply-profile", async (req, res) => {
    try {
      const portRaw = String(req.body?.port || "").trim();
      const profileId = String(req.body?.profileId || "").trim();
      if (!portRaw || !profileId) return res.status(400).json({ success: false, error: "port and profileId are required" });
      const port = allowlistShellArg(portRaw, "port");
      const template = process.env.MOUSE_SIK_AT_CMD || "";
      if (!template.trim()) return res.status(503).json({ success: false, error: "MOUSE_SIK_AT_CMD is not configured" });
      const cmds = SIK_MODEM_PROFILES[profileId];
      if (!cmds) return res.status(404).json({ success: false, error: "modem profile not found" });

      const results: Array<{ command: string; success: boolean; stdout: string; stderr: string; code: number | null }> = [];
      for (const c of cmds) {
        const cmdSafe = allowlistShellArg(String(c || "").replace(/'/g, ""), "cmd");
        const argv = buildArgv(template, { port, cmd: cmdSafe });
        const result = await new Promise<{ success: boolean; stdout: string; stderr: string; code: number | null }>((resolve) => {
          const proc = spawn(argv.file, argv.args, { cwd: process.cwd(), env: process.env });
          let out = "";
          let err = "";
          proc.stdout.on("data", (d: Buffer) => (out += d.toString()));
          proc.stderr.on("data", (d: Buffer) => (err += d.toString()));
          proc.on("close", (code) => resolve({ success: code === 0, stdout: out.trim(), stderr: err.trim(), code }));
        });
        results.push({ command: c, ...result });
      }
      const failed = results.filter((r) => !r.success);
      res.json({ success: failed.length === 0, port, profileId, results, failedCount: failed.length });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || "SiK modem profile apply failed" });
    }
  });

  app.get("/api/mavlink/serial-passthrough/status", async (_req, res) => {
    res.json({ success: true, state: serialPassthroughState });
  });

  app.post("/api/mavlink/serial-passthrough/start", async (req, res) => {
    try {
      if (runtimeProcs.serialPassthrough) return res.status(409).json({ success: false, error: "Serial passthrough already running" });
      const connectionStringRaw = String(req.body?.connectionString || "").trim();
      const localPort = Number(req.body?.localPort || 5760);
      if (!connectionStringRaw) return res.status(400).json({ success: false, error: "connectionString is required" });
      if (!Number.isFinite(localPort) || localPort < 1 || localPort > 65535) {
        return res.status(400).json({ success: false, error: "localPort must be 1..65535" });
      }
      // The passthrough tool connects to this as a MAVLink master, so it gets the
      // same rules as the bridges' --connection (serial, local networks only).
      let validated: string;
      try {
        validated = validateConnectionString(connectionStringRaw);
      } catch (e: any) {
        if (e instanceof ConnectionStringError) return res.status(400).json({ success: false, error: `Invalid connection: ${e.message}` });
        throw e;
      }
      if (!Number.isInteger(localPort)) return res.status(400).json({ success: false, error: "localPort must be 1..65535" });
      const connectionString = allowlistShellArg(validated, "conn");
      const portStr = allowlistShellArg(String(localPort), "port");

      const template = process.env.MOUSE_SERIAL_PASSTHROUGH_CMD || "";
      if (!template.trim()) {
        return res.status(503).json({
          success: false,
          error: "MOUSE_SERIAL_PASSTHROUGH_CMD is not configured",
          example: "mavproxy.py --master={conn} --out=udp:127.0.0.1:{port}",
        });
      }

      const argv = buildArgv(template, { conn: connectionString, port: portStr });
      const cmd = [argv.file, ...argv.args].join(" ");
      const child = spawn(argv.file, argv.args, {
        cwd: process.cwd(),
        env: process.env,
        stdio: "ignore",
      });
      runtimeProcs.serialPassthrough = child;
      serialPassthroughState.running = true;
      serialPassthroughState.command = cmd;
      serialPassthroughState.startedAt = new Date().toISOString();
      serialPassthroughState.message = `Running on local port ${localPort}`;
      scheduleRuntimeStatePersist();

      // "close" fires after "exit" and also when the program could not start
      // (ENOENT fires "error" then "close", never "exit"). Only the current child
      // may clear the state: a stopped or replaced one must not clear its successor.
      child.on("error", (err) => {
        if (runtimeProcs.serialPassthrough !== child) return;
        serialPassthroughState.message = `Failed: ${err?.message || err}`;
      });
      child.on("close", (code) => {
        if (runtimeProcs.serialPassthrough !== child) return;
        runtimeProcs.serialPassthrough = null;
        serialPassthroughState.running = false;
        if (!String(serialPassthroughState.message || "").startsWith("Failed")) serialPassthroughState.message = code ? `Stopped (exit ${code})` : "Stopped";
        scheduleRuntimeStatePersist();
      });

      res.json({ success: true, state: serialPassthroughState });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || "Failed to start serial passthrough" });
    }
  });

  app.post("/api/mavlink/serial-passthrough/stop", async (_req, res) => {
    try {
      if (runtimeProcs.serialPassthrough) {
        runtimeProcs.serialPassthrough.kill("SIGTERM");
        runtimeProcs.serialPassthrough = null;
      }
      serialPassthroughState.running = false;
      serialPassthroughState.message = "Stopped";
      scheduleRuntimeStatePersist();
      res.json({ success: true, state: serialPassthroughState });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || "Failed to stop serial passthrough" });
    }
  });

  const startRtkNtripProcess = (
    host: string,
    port: number,
    mountpoint: string,
    username: string,
    password: string,
    connectionString: string,
  ): { ok: boolean; error?: string } => {
    if (runtimeProcs.rtkNtrip) return { ok: false, error: "RTK/NTRIP already running" };
    const template = process.env.MOUSE_NTRIP_CLIENT_CMD || "";
    if (!template.trim()) {
      return {
        ok: false,
        error: "MOUSE_NTRIP_CLIENT_CMD is not configured (example: str2str -in ntrip://{user}:{pass}@{host}:{port}/{mount} -out serial://{conn})",
      };
    }
    try {
      host = allowlistShellArg(host, "host");
      mountpoint = allowlistShellArg(mountpoint, "mount");
      username = allowlistShellArg(username, "user");
      password = allowlistShellArg(password, "pass");
      if (!username && password) throw new Error("Invalid credentials: a password needs a username (leave both empty for an anonymous caster)");
      connectionString = allowlistShellArg(connectionString, "conn");
    } catch (e: any) {
      return { ok: false, error: e?.message || "Invalid parameter" };
    }
    let argv: { file: string; args: string[] };
    try {
      const portStr = allowlistShellArg(String(port), "port");
      argv = buildArgv(template, { host, port: portStr, mount: mountpoint, user: username, pass: password, conn: connectionString });
    } catch (e: any) {
      return { ok: false, error: e?.message || "Invalid command template" };
    }
    const cmd = [argv.file, ...argv.args].join(" ");
    const child = spawn(argv.file, argv.args, {
      cwd: process.cwd(),
      env: process.env,
      stdio: "ignore",
    });
    runtimeProcs.rtkNtrip = child;
    rtkNtripState.running = true;
    rtkNtripState.command = redactCommand(cmd); // never retain the credential
    rtkNtripState.startedAt = new Date().toISOString();
    rtkNtripState.host = host;
    rtkNtripState.port = port;
    rtkNtripState.mountpoint = mountpoint;
    rtkNtripState.message = "RTK/NTRIP streaming active";
    scheduleRuntimeStatePersist();
    // "close" fires after "exit" and also when the program could not start
    // (ENOENT fires "error" then "close", never "exit"). Only the current child
    // may clear the state: a stopped or replaced one must not clear its successor.
    child.on("error", (err) => {
      if (runtimeProcs.rtkNtrip !== child) return;
      rtkNtripState.message = `Failed: ${err?.message || err}`;
    });
    child.on("close", (code) => {
      if (runtimeProcs.rtkNtrip !== child) return;
      runtimeProcs.rtkNtrip = null;
      rtkNtripState.running = false;
      if (!String(rtkNtripState.message || "").startsWith("Failed")) rtkNtripState.message = code ? `Stopped (exit ${code})` : "Stopped";
      scheduleRuntimeStatePersist();
    });
    return { ok: true };
  };

  app.get("/api/mavlink/rtk/profiles", async (_req, res) => {
    try {
      const profiles = await readRtkProfiles();
      res.json({ success: true, profiles: profiles.map(redactRtkProfile) });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || "Failed to list RTK profiles" });
    }
  });

  app.get("/api/mavlink/rtk/profiles/export", async (_req, res) => {
    try {
      const profiles = await readRtkProfiles();
      res.setHeader("Content-Type", "application/json");
      res.setHeader("Content-Disposition", `attachment; filename="rtk-profiles-${Date.now()}.json"`);
      res.send(JSON.stringify({ profiles: profiles.map(redactRtkProfile) }, null, 2));
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || "Failed to export RTK profiles" });
    }
  });

  app.post("/api/mavlink/rtk/profiles", async (req, res) => {
    try {
      const name = String(req.body?.name || "").trim();
      const host = String(req.body?.host || "").trim();
      const port = Number(req.body?.port || 2101);
      const mountpoint = String(req.body?.mountpoint || "").trim();
      const username = String(req.body?.username || "").trim();
      const password = String(req.body?.password || "").trim();
      const id = String(req.body?.id || "").trim();
      if (!name || !host || !mountpoint) {
        return res.status(400).json({ success: false, error: "name, host, and mountpoint are required" });
      }

      const profiles = await readRtkProfiles();
      const now = new Date().toISOString();
      const profileId = id || `rtk-${Date.now()}`;
      const existingIdx = profiles.findIndex((p) => p.id === profileId);
      const profile: RtkProfile = {
        id: profileId,
        name,
        host,
        port: Number.isFinite(port) ? port : 2101,
        mountpoint,
        username,
        password,
        createdAt: existingIdx >= 0 ? profiles[existingIdx].createdAt : now,
        updatedAt: now,
      };
      if (existingIdx >= 0) profiles[existingIdx] = profile;
      else profiles.push(profile);
      await writeRtkProfiles(profiles);
      res.json({ success: true, profile: redactRtkProfile(profile) });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || "Failed to save RTK profile" });
    }
  });

  app.post("/api/mavlink/rtk/profiles/import", async (req, res) => {
    try {
      const incoming = Array.isArray(req.body?.profiles) ? req.body.profiles : [];
      if (!incoming.length) return res.status(400).json({ success: false, error: "profiles array is required" });

      const current = await readRtkProfiles();
      const byId = new Map<string, RtkProfile>(current.map((p) => [p.id, p]));
      const now = new Date().toISOString();
      let imported = 0;
      let skipped = 0;

      for (const raw of incoming) {
        const id = String(raw?.id || `rtk-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`).trim();
        const name = String(raw?.name || "").trim();
        const host = String(raw?.host || "").trim();
        const mountpoint = String(raw?.mountpoint || "").trim();
        if (!name || !host || !mountpoint) {
          skipped += 1;
          continue;
        }
        const existing = byId.get(id);
        byId.set(id, {
          id,
          name,
          host,
          port: Number(raw?.port || 2101),
          mountpoint,
          username: String(raw?.username || "").trim(),
          password: String(raw?.password || "").trim(),
          createdAt: existing?.createdAt || now,
          updatedAt: now,
        });
        imported += 1;
      }

      await writeRtkProfiles(Array.from(byId.values()));
      res.json({ success: true, imported, skipped, total: byId.size });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || "Failed to import RTK profiles" });
    }
  });

  app.delete("/api/mavlink/rtk/profiles/:id", async (req, res) => {
    try {
      const id = String(req.params.id || "").trim();
      const profiles = await readRtkProfiles();
      const next = profiles.filter((p) => p.id !== id);
      await writeRtkProfiles(next);
      res.json({ success: true, removed: profiles.length - next.length });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || "Failed to delete RTK profile" });
    }
  });

  app.get("/api/mavlink/rtk/status", async (_req, res) => {
    const state = { ...rtkNtripState, command: redactCommand(rtkNtripState.command || "") };
    res.json({ success: true, state });
  });

  app.post("/api/mavlink/rtk/start", async (req, res) => {
    try {
      const host = String(req.body?.host || "").trim();
      const port = Number(req.body?.port || 2101);
      const mountpoint = String(req.body?.mountpoint || "").trim();
      const username = String(req.body?.username || "").trim();
      const password = String(req.body?.password || "").trim();
      const connectionString = String(req.body?.connectionString || "").trim();
      if (!host || !mountpoint || !connectionString) {
        return res.status(400).json({ success: false, error: "host, mountpoint, and connectionString are required" });
      }
      const started = startRtkNtripProcess(host, port, mountpoint, username, password, connectionString);
      if (!started.ok) return res.status(409).json({ success: false, error: started.error });
      res.json({ success: true, state: redactRtkState(rtkNtripState) });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || "Failed to start RTK/NTRIP" });
    }
  });

  app.post("/api/mavlink/rtk/reconnect", async (req, res) => {
    try {
      const connectionString = String(req.body?.connectionString || "").trim();
      const profileId = String(req.body?.profileId || "").trim();
      if (!connectionString || !profileId) {
        return res.status(400).json({ success: false, error: "connectionString and profileId are required" });
      }

      const profiles = await readRtkProfiles();
      const profile = profiles.find((p) => p.id === profileId);
      if (!profile) return res.status(404).json({ success: false, error: "RTK profile not found" });

      if (runtimeProcs.rtkNtrip) {
        runtimeProcs.rtkNtrip.kill("SIGTERM");
        runtimeProcs.rtkNtrip = null;
      }
      rtkNtripState.running = false;
      rtkNtripState.message = "Reconnecting";
      scheduleRuntimeStatePersist();

      const started = startRtkNtripProcess(
        profile.host,
        profile.port,
        profile.mountpoint,
        profile.username,
        profile.password,
        connectionString,
      );
      if (!started.ok) return res.status(409).json({ success: false, error: started.error });
      res.json({ success: true, state: redactRtkState(rtkNtripState), profile: redactRtkProfile(profile) });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || "Failed to reconnect RTK/NTRIP" });
    }
  });

  app.get("/api/mavlink/gps-inject/status", async (_req, res) => {
    res.json({ success: true, state: gpsInjectState });
  });

  // True while a start request is between its "already running?" check and
  // spawning the injector (it awaits the RTK profile file), so a second start
  // sent at the same moment cannot launch a second injector on the same port.
  let gpsInjectStarting = false;
  app.post("/api/mavlink/gps-inject/start", async (req, res) => {
    if (runtimeProcs.gpsInject || gpsInjectStarting) {
      return res.status(409).json({ success: false, error: "GPS inject already running" });
    }
    gpsInjectStarting = true;
    try {
      const connectionString = String(req.body?.connectionString || "").trim();
      if (!connectionString) return res.status(400).json({ success: false, error: "connectionString is required" });

      let host = String(req.body?.host || "").trim();
      let port = Number(req.body?.port || 2101);
      let mountpoint = String(req.body?.mountpoint || "").trim();
      let username = String(req.body?.username || "").trim();
      let password = String(req.body?.password || "").trim();
      const profileId = String(req.body?.profileId || "").trim();
      if (profileId) {
        const profiles = await readRtkProfiles();
        const p = profiles.find((x) => x.id === profileId);
        if (!p) return res.status(404).json({ success: false, error: "RTK profile not found" });
        host = p.host;
        port = p.port;
        mountpoint = p.mountpoint;
        username = p.username;
        password = p.password;
      }
      if (!host || !mountpoint) {
        return res.status(400).json({ success: false, error: "host and mountpoint (or profileId) are required" });
      }

      // A value that fails the allowlist is the caller's mistake: 400, not 500.
      let hostSafe: string, mountSafe: string, userSafe: string, passSafe: string, connSafe: string, portStr: string;
      try {
        hostSafe = allowlistShellArg(host, "host");
        mountSafe = allowlistShellArg(mountpoint, "mount");
        userSafe = allowlistShellArg(username, "user");
        passSafe = allowlistShellArg(password, "pass");
        connSafe = allowlistShellArg(connectionString, "conn");
        portStr = allowlistShellArg(String(port), "port");
        if (!userSafe && passSafe) throw new Error("Invalid credentials: a password needs a username (leave both empty for an anonymous caster)");
      } catch (e: any) {
        return res.status(400).json({ success: false, error: e?.message || "Invalid parameter" });
      }

      const template = process.env.MOUSE_GPS_INJECT_CMD || "";
      if (!template.trim()) {
        return res.status(503).json({
          success: false,
          error: "MOUSE_GPS_INJECT_CMD is not configured",
          example: "str2str -in ntrip://{user}:{pass}@{host}:{port}/{mount} -out serial://{conn}",
        });
      }

      const argv = buildArgv(template, { host: hostSafe, port: portStr, mount: mountSafe, user: userSafe, pass: passSafe, conn: connSafe });
      const cmd = [argv.file, ...argv.args].join(" ");
      const child = spawn(argv.file, argv.args, {
        cwd: process.cwd(),
        env: process.env,
        stdio: "ignore",
      });
      runtimeProcs.gpsInject = child;
      gpsInjectState.running = true;
      gpsInjectState.command = redactCommand(cmd); // never retain the credential
      gpsInjectState.startedAt = new Date().toISOString();
      gpsInjectState.profileId = profileId;
      gpsInjectState.message = "GPS injection active";
      scheduleRuntimeStatePersist();

      // "close" fires after "exit" and also when the program could not start
      // (ENOENT fires "error" then "close", never "exit"). Only the current child
      // may clear the state: a stopped or replaced one must not clear its successor.
      child.on("error", (err) => {
        if (runtimeProcs.gpsInject !== child) return;
        gpsInjectState.message = `Failed: ${err?.message || err}`;
      });
      child.on("close", (code) => {
        if (runtimeProcs.gpsInject !== child) return;
        runtimeProcs.gpsInject = null;
        gpsInjectState.running = false;
        if (!String(gpsInjectState.message || "").startsWith("Failed")) gpsInjectState.message = code ? `Stopped (exit ${code})` : "Stopped";
        scheduleRuntimeStatePersist();
      });

      res.json({ success: true, state: gpsInjectState });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || "Failed to start GPS inject" });
    } finally {
      gpsInjectStarting = false;
    }
  });

  app.post("/api/mavlink/gps-inject/stop", async (_req, res) => {
    try {
      if (runtimeProcs.gpsInject) {
        runtimeProcs.gpsInject.kill("SIGTERM");
        runtimeProcs.gpsInject = null;
      }
      gpsInjectState.running = false;
      gpsInjectState.message = "Stopped";
      scheduleRuntimeStatePersist();
      res.json({ success: true, state: gpsInjectState });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || "Failed to stop GPS inject" });
    }
  });

  app.post("/api/mavlink/rtk/stop", async (_req, res) => {
    try {
      if (runtimeProcs.rtkNtrip) {
        runtimeProcs.rtkNtrip.kill("SIGTERM");
        runtimeProcs.rtkNtrip = null;
      }
      rtkNtripState.running = false;
      rtkNtripState.message = "Stopped";
      scheduleRuntimeStatePersist();
      res.json({ success: true, state: rtkNtripState });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || "Failed to stop RTK/NTRIP" });
    }
  });
}
