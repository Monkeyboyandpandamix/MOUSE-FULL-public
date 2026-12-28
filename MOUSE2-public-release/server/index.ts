import { serveStatic } from "./static";
import { createApp, log } from "./app";
import path from "path";
import { spawn } from "child_process";
import { existsSync, readFileSync } from "fs";

function loadEnvFile(filePath = ".env") {
  try {
    const abs = path.resolve(process.cwd(), filePath);
    if (!existsSync(abs)) return;
    const lines = readFileSync(abs, "utf8").split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      if (!key || process.env[key] != null) continue;
      let value = trimmed.slice(eq + 1).trim();
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }
      process.env[key] = value;
    }
  } catch {
    // ignore .env parse/load failures; system env still applies
  }
}

loadEnvFile();

export { log };

async function ensureRuntimeDependencies() {
  const runningInCloud =
    Boolean(process.env.K_SERVICE) ||
    Boolean(process.env.GOOGLE_CLOUD_PROJECT) ||
    String(process.env.PORT || "") === "8080";
  if (runningInCloud) {
    log("runtime deps bootstrap skipped in cloud runtime", "bootstrap");
    return;
  }

  // Check the interpreter the bridges will actually run (server/pythonEnv.ts).
  const { PYTHON_EXEC: pythonExec } = await import("./pythonEnv");
  const scriptPath = path.resolve(process.cwd(), "scripts", "runtime_bootstrap.py");
  await new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };

    // Check-only unless the operator opts in: installing unpinned packages from
    // PyPI on every start is a supply-chain risk and changes the interpreter.
    const autoInstall = String(process.env.MOUSE_AUTO_INSTALL_PY_DEPS || "").trim() === "1";
    const proc = spawn(pythonExec, autoInstall ? [scriptPath, "--install"] : [scriptPath], {
      cwd: process.cwd(),
      env: process.env,
    });

    const timeout = setTimeout(() => {
      log("runtime deps bootstrap timed out; continuing startup", "bootstrap");
      try {
        proc.kill("SIGTERM");
      } catch {}
      done();
    }, 8000);

    let out = "";
    let err = "";
    proc.stdout.on("data", (d: Buffer) => (out += d.toString()));
    proc.stderr.on("data", (d: Buffer) => (err += d.toString()));
    proc.on("error", (e: any) => {
      clearTimeout(timeout);
      log(`runtime deps bootstrap skipped (${e?.message || "spawn error"})`, "bootstrap");
      done();
    });
    proc.on("close", (code) => {
      clearTimeout(timeout);
      if (code === 0) {
        log(`runtime deps ready: ${out.trim()}`, "bootstrap");
      } else {
        log(`runtime deps bootstrap warning (continuing): ${out.trim() || err.trim()}`, "bootstrap");
      }
      done();
    });
  });
}

(async () => {
  await ensureRuntimeDependencies();
  // Register on DATA_DIR and warn if another server process already uses it:
  // FileStorage collections are coordinated by a lock file, other state is not.
  try {
    const { registerDataDirProcess } = await import("./storage/dataDirLock");
    const { resolveDataDir } = await import("./dataDir");
    const useDb = process.env.USE_DB === "1" || process.env.USE_DB === "true";
    registerDataDirProcess(resolveDataDir(), useDb ? "db" : "file");
  } catch (error: any) {
    log(`could not check for other processes on DATA_DIR: ${error?.message || error}`, "storage");
  }
  const { app, httpServer } = await createApp();

  // importantly only setup vite in development and after
  // setting up all the other routes so the catch-all route
  // doesn't interfere with the other routes
  const runningFromDist = process.argv[1]?.includes(`${path.sep}dist${path.sep}`);
  if (process.env.NODE_ENV === "production" || runningFromDist) {
    serveStatic(app);
  } else {
    const { setupVite } = await import("./vite");
    await setupVite(httpServer, app);
  }

  // Serve the app on PORT when provided, otherwise default to 5000.
  // If default port is busy, automatically move to the next available port.
  const requestedPort = parseInt(process.env.PORT || "5000", 10);
  const portExplicitlySet = Boolean(process.env.PORT);
  const maxAutoPort = portExplicitlySet ? requestedPort : requestedPort + 20;
  // HOST overrides the bind address (e.g. HOST=127.0.0.1 to keep a local or
  // test instance off the network). Electron uses 127.0.0.1 to avoid conflicts
  // with Mac AirPlay on 0.0.0.0:5000; otherwise all interfaces.
  const host = String(process.env.HOST || "").trim() || (process.env.ELECTRON_APP ? "127.0.0.1" : "0.0.0.0");

  const startListening = (port: number) => {
    const onListenError = (error: any) => {
      if (error?.code === "EADDRINUSE" && !portExplicitlySet && port < maxAutoPort) {
        log(`port ${port} is in use, retrying on ${port + 1}`);
        startListening(port + 1);
        return;
      }
      throw error;
    };

    httpServer.once("error", onListenError);
    httpServer.listen(
      {
        port,
        host,
      },
      () => {
        httpServer.off("error", onListenError);
        if (port !== requestedPort) {
          log(`default port ${requestedPort} unavailable, serving on ${host}:${port}`);
        } else {
          log(`serving on ${host}:${port}`);
        }
      },
    );
  };

  startListening(requestedPort);

  // SHUTDOWN-1: Electron and service managers send SIGTERM. Save runtime state,
  // stop helper processes and close sockets before exiting.
  const { runShutdownTasks } = await import("./shutdown");
  let stopping = false;
  const shutdown = (signal: NodeJS.Signals) => {
    if (stopping) return;
    stopping = true;
    log(`${signal} received, shutting down`);
    const force = setTimeout(() => process.exit(0), 6000);
    force.unref();
    void runShutdownTasks(4000).finally(() => {
      httpServer.close(() => process.exit(0));
      httpServer.closeAllConnections?.();
    });
  };
  process.once("SIGTERM", () => shutdown("SIGTERM"));
  process.once("SIGINT", () => shutdown("SIGINT"));
})().catch((error: any) => {
  // A server that failed to start (migration error, missing build, ...) must
  // exit so Electron or the service manager sees it, not idle without listening.
  console.error("[server] failed to start:", error?.stack || error);
  process.exit(1);
});

// A promise rejected with no handler used to stop the whole server (Node's
// default since v15), taking every telemetry stream and GCS heartbeat with it.
process.on("unhandledRejection", (reason: any) => {
  console.error("[server] unhandled promise rejection:", reason?.stack || reason);
});
