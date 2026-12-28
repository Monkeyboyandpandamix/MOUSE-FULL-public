/**
 * Shared harness for HTTP route tests: the real app from createApp() on an
 * ephemeral port with a fresh DATA_DIR, plus a fake MAVLink bridge.
 *
 * The fake bridge replaces the process spawner behind server/bridge.ts
 * (safeSpawn), so every route reaches the same code it uses in production,
 * including --connection validation, and only the child process is fake. Each
 * spawn is recorded; a per-test handler decides what the "bridge" prints.
 *
 * Passwords are random per run and never printed.
 */
import { before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { removeAtExit } from "./removeAtExit";

export type Role = "admin" | "operator" | "viewer";

export interface SpawnCall {
  command: string;
  args: string[];
  /** Basename of the script (args[0]) or of the command when there is no script. */
  script: string;
  stdin: string;
  /** The environment the child was given, when the spawner was passed one (else it inherits process.env). */
  env?: NodeJS.ProcessEnv;
}

export interface BridgeReply {
  /** Printed on stdout. Objects are JSON-encoded. */
  stdout?: unknown;
  stderr?: string;
  code?: number;
  /** Emit 'error' (as a missing interpreter would) instead of running. */
  spawnError?: string;
  /** Never exits until killed (after printing `stdout`, if given). */
  hang?: boolean;
  delayMs?: number;
}

export type BridgeHandler = (call: SpawnCall) => BridgeReply | undefined;

const PW: Record<Role, string> = {
  admin: `A1-${randomBytes(12).toString("hex")}`,
  operator: `O1-${randomBytes(12).toString("hex")}`,
  viewer: `V1-${randomBytes(12).toString("hex")}`,
};

export const calls: SpawnCall[] = [];
let handler: BridgeHandler = () => undefined;
const liveChildren = new Set<any>();

/** Sets what the fake bridge prints for the following spawns (until the next call). */
export function onBridge(h: BridgeHandler): void {
  handler = h;
}

/** Spawns of MAVLink bridge scripts (mavlink_*.py) since `from`. */
export function bridgeCalls(from = 0): SpawnCall[] {
  return calls.slice(from).filter((c) => /^mavlink_.*\.py$/.test(c.script));
}

/** Value following `flag` in a recorded argv. */
export function argOf(c: SpawnCall, flag: string): string | undefined {
  const i = c.args.indexOf(flag);
  return i >= 0 ? c.args[i + 1] : undefined;
}

function fakeSpawn(command: string, args: readonly string[] = [], options?: { env?: NodeJS.ProcessEnv }): any {
  const call: SpawnCall = {
    command,
    args: [...args].map(String),
    script: path.basename(String(args[0] ?? command)),
    stdin: "",
    env: options?.env ? { ...options.env } : undefined,
  };
  calls.push(call);
  const reply: BridgeReply = handler(call) ?? { stdout: { success: false, error: "no fake reply configured" }, code: 1 };

  const child: any = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new Writable({
    write(chunk, _enc, cb) {
      call.stdin += chunk.toString();
      cb();
    },
  });
  child.exitCode = null;
  child.signalCode = null;
  child.pid = 40000 + calls.length;
  let finished = false;
  const finish = (code: number | null, signal: string | null) => {
    if (finished) return;
    finished = true;
    liveChildren.delete(child);
    child.exitCode = code;
    child.signalCode = signal;
    child.stdout.end();
    child.stderr.end();
    setImmediate(() => {
      child.emit("exit", code, signal);
      child.emit("close", code, signal);
    });
  };
  child.kill = (signal = "SIGTERM") => {
    finish(null, String(signal));
    return true;
  };
  liveChildren.add(child);

  setTimeout(() => {
    if (finished) return;
    if (reply.spawnError) {
      const err: any = new Error(`spawn ${command} ${reply.spawnError}`);
      err.code = reply.spawnError;
      child.emit("error", err);
      finish(-2, null);
      return;
    }
    if (reply.stdout !== undefined) {
      child.stdout.write(typeof reply.stdout === "string" ? reply.stdout : JSON.stringify(reply.stdout) + "\n");
    }
    if (reply.hang) return; // a long-lived process: prints, then runs until killed
    if (reply.stderr) child.stderr.write(reply.stderr);
    finish(reply.code ?? 0, null);
  }, reply.delayMs ?? 0);
  return child;
}

export interface Harness {
  base: string;
  dataDir: string;
  tokens: Record<Role, string>;
  call: (method: string, p: string, opts?: { token?: string; role?: Role; body?: unknown }) => Promise<{ status: number; json: any; text: string }>;
}

/**
 * Registers before/after hooks that start the app with the fake bridge and log
 * in each role once. `env` is applied before the app is imported.
 */
export function useRouteHarness(env: Record<string, string> = {}): Harness {
  const h: Harness = {
    base: "",
    dataDir: mkdtempSync(path.join(tmpdir(), "mouse-routes-")),
    tokens: { admin: "", operator: "", viewer: "" },
    call: async (method, p, opts = {}) => {
      const headers: Record<string, string> = {};
      const token = opts.token ?? (opts.role ? h.tokens[opts.role] : undefined);
      if (token) headers["x-session-token"] = token;
      let body: string | undefined;
      if (opts.body !== undefined) {
        headers["content-type"] = "application/json";
        body = JSON.stringify(opts.body);
      }
      const res = await fetch(h.base + p, { method, headers, body });
      const text = await res.text();
      let json: any = null;
      try { json = JSON.parse(text); } catch { /* not JSON */ }
      return { status: res.status, json, text };
    },
  };
  let server: Server | undefined;

  before(async () => {
    Object.assign(process.env, {
      DATA_DIR: h.dataDir,
      DEFAULT_ADMIN_PASSWORD: PW.admin,
      DEFAULT_OPERATOR_PASSWORD: PW.operator,
      DEFAULT_VIEWER_PASSWORD: PW.viewer,
      NODE_ENV: "test",
    });
    for (const k of Object.keys(process.env)) {
      if (/^(FIREBASE_|GOOGLE_|GCLOUD_|MOUSE_TELEMETRY_STREAMS|MOUSE_MAVLINK_SIGNING_KEY|MOUSE_SIGNING_STORE_SECRET|MOUSE_MAX_TAKEOFF_ALT_M)/.test(k)) delete process.env[k];
    }
    // After the clean-up, so a test can set one of those on purpose (e.g. GOOGLE_CLIENT_ID).
    Object.assign(process.env, env);
    const { __setSpawnerForTests } = await import("../../../server/bridge");
    __setSpawnerForTests(fakeSpawn as any);
    const { createApp } = await import("../../../server/app");
    const { httpServer } = await createApp();
    server = httpServer;
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    h.base = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;
    for (const role of ["admin", "operator", "viewer"] as Role[]) {
      const r = await h.call("POST", "/api/auth/login", { body: { username: role, password: PW[role] } });
      assert.equal(r.status, 200, `login ${role}`);
      h.tokens[role] = r.json.sessionToken;
    }
  });

  // Each test starts with empty command-rate counters (30/min per user); the
  // limit itself is unchanged and has its own test.
  beforeEach(async () => {
    const { __resetCommandRateLimitForTests } = await import("../../../server/rateLimit");
    __resetCommandRateLimitForTests();
    // Command leases are per drone and last 2 min; tests share CONN across roles,
    // so each test starts with no lease held (lease tests run all steps in one test).
    const { commandLeases } = await import("../../../server/routes/shared");
    commandLeases.clear();
  });

  after(async () => {
    try {
      for (const c of liveChildren) c.kill("SIGKILL");
      server?.closeAllConnections?.();
      await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
      removeAtExit(h.dataDir);
    } finally {
      // registerRoutes starts timers with no stop hook; this file has its own process.
      setImmediate(() => process.exit(process.exitCode ?? 0));
    }
  });

  return h;
}

/** A connection string that passes RI-S9 validation and reaches nothing (the bridge is fake). */
export const CONN = "tcp:127.0.0.1:5760";
