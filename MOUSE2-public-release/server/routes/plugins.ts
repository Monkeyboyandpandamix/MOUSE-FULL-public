// Routes moved out of server/routes.ts (registerRoutes) by script/extract-routes.ts.
import type { Express } from "express";
import { safeSpawn as spawn } from "../bridge";
import { existsSync,mkdirSync } from "fs";
import { readFile,writeFile,readdir,chmod } from "fs/promises";
import path from "path";
import { buildPluginToolSpawnSpec, normalizePluginId, pluginToolEnv } from "../pluginToolRunner";
import { DATA_DIR, PLUGINS_DIR, readPluginState, writePluginState } from "./shared";
import type { RouteDeps } from "./deps";

/** Returned stdout/stderr per plugin tool run (each). */
const PLUGIN_TOOL_OUTPUT_LIMIT = 12000;

/** 5 minutes, or MOUSE_PLUGIN_TOOL_TIMEOUT_MS (1 s to 1 h), read per run. */
function pluginToolTimeoutMs(): number {
  const v = Number(process.env.MOUSE_PLUGIN_TOOL_TIMEOUT_MS);
  return Number.isFinite(v) && v > 0 ? Math.max(1000, Math.min(3_600_000, Math.round(v))) : 300_000;
}

export function registerPluginRoutes(app: Express, deps: RouteDeps): void {
  app.get("/api/plugins", async (_req, res) => {
    try {
      mkdirSync(PLUGINS_DIR, { recursive: true });
      const entries = await readdir(PLUGINS_DIR, { withFileTypes: true });
      const state = await readPluginState();
      const plugins: any[] = [];
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const id = entry.name;
        const manifestPath = path.join(PLUGINS_DIR, id, "plugin.json");
        if (!existsSync(manifestPath)) continue;
        try {
          const raw = await readFile(manifestPath, "utf-8");
          const manifest = JSON.parse(raw);
          plugins.push({
            id,
            name: String(manifest?.name || id),
            version: String(manifest?.version || "0.0.0"),
            description: String(manifest?.description || ""),
            tools: Array.isArray(manifest?.tools) ? manifest.tools : [],
            enabled: state[id]?.enabled !== false,
          });
        } catch {
          plugins.push({ id, name: id, version: "0.0.0", description: "Invalid plugin manifest", tools: [], enabled: false });
        }
      }
      res.json({ success: true, plugins });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || "Failed to load plugins" });
    }
  });

  app.post("/api/plugins/:id/enable", async (req, res) => {
    try {
      const id = normalizePluginId(req.params.id);
      const enabled = req.body?.enabled !== false;
      const state = await readPluginState();
      state[id] = { enabled };
      await writePluginState(state);
      res.json({ success: true, id, enabled });
    } catch (error: any) {
      if (String(error?.message || "").toLowerCase().includes("invalid plugin id")) {
        return res.status(400).json({ success: false, error: error.message });
      }
      res.status(500).json({ success: false, error: error?.message || "Failed to update plugin state" });
    }
  });

  app.post("/api/plugins/:id/run-tool", async (req, res) => {
    try {
      const id = normalizePluginId(req.params.id);
      const toolId = String(req.body?.toolId || "").trim();
      const userArgs = req.body?.args ?? [];
      const state = await readPluginState();
      if (state[id] && state[id].enabled === false) {
        return res.status(403).json({ success: false, error: "Plugin is disabled" });
      }

      const pluginDir = path.resolve(PLUGINS_DIR, id);
      if (!pluginDir.startsWith(`${path.resolve(PLUGINS_DIR)}${path.sep}`)) {
        return res.status(400).json({ success: false, error: "Invalid plugin path" });
      }

      const manifestPath = path.join(pluginDir, "plugin.json");
      if (!existsSync(manifestPath)) return res.status(404).json({ success: false, error: "Plugin not found" });
      const raw = await readFile(manifestPath, "utf-8");
      const manifest = JSON.parse(raw);
      const tools = Array.isArray(manifest?.tools) ? manifest.tools : [];
      const tool = tools.find((t: any) => String(t?.id || "") === toolId);
      if (!tool || !String(tool.exec || tool.command || "").trim()) {
        return res.status(404).json({ success: false, error: "Tool not found in plugin manifest" });
      }

      // Every error from the spec builder is a refused manifest or request
      // (interpreter options, script outside the plugin, runtime args, ...): 400.
      let spawnSpec;
      try {
        spawnSpec = buildPluginToolSpawnSpec({
          pluginsDir: PLUGINS_DIR,
          pluginId: id,
          tool,
          userArgs,
        });
      } catch (e: any) {
        return res.status(400).json({ success: false, error: String(e?.message || "Invalid plugin tool") });
      }

      const proc = spawn(spawnSpec.command, spawnSpec.args, {
        cwd: spawnSpec.cwd,
        env: pluginToolEnv(),
        shell: false,
      });
      // PROD-PROC: a tool that never exits held the request (and its output in
      // memory) forever. Keep only what is returned, and stop it at a deadline.
      let out = "";
      let err = "";
      const keep = (buf: string, d: Buffer) => (buf.length >= PLUGIN_TOOL_OUTPUT_LIMIT ? buf : (buf + d.toString()).slice(0, PLUGIN_TOOL_OUTPUT_LIMIT));
      proc.stdout.on("data", (d: Buffer) => (out = keep(out, d)));
      proc.stderr.on("data", (d: Buffer) => (err = keep(err, d)));
      const timeoutMs = pluginToolTimeoutMs();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        proc.kill("SIGKILL");
      }, timeoutMs);
      timer.unref?.();
      proc.on("close", (code) => {
        clearTimeout(timer);
        res.json({
          success: code === 0 && !timedOut,
          pluginId: id,
          toolId,
          code,
          ...(timedOut ? { error: `Plugin tool did not finish within ${Math.round(timeoutMs / 1000)} s and was stopped` } : {}),
          stdout: out,
          stderr: err,
        });
      });
    } catch (error: any) {
      const msg = String(error?.message || "");
      if (
        msg.toLowerCase().includes("invalid plugin id") ||
        msg.toLowerCase().includes("path escapes plugin directory") ||
        msg.toLowerCase().includes("legacy shell command tools are disabled") ||
        msg.toLowerCase().includes("allowlisted")
      ) {
        return res.status(400).json({ success: false, error: msg });
      }
      res.status(500).json({ success: false, error: error?.message || "Failed to run plugin tool" });
    }
  });

  app.post("/api/plugins/sdk/create-template", async (req, res) => {
    try {
      const id = normalizePluginId(String(req.body?.id || "").trim().toLowerCase());
      const name = String(req.body?.name || "").trim();
      const pluginDir = path.join(PLUGINS_DIR, id);
      const toolsDir = path.join(pluginDir, "tools");
      if (existsSync(pluginDir)) return res.status(409).json({ success: false, error: "plugin id already exists" });
      mkdirSync(toolsDir, { recursive: true });
      const manifest = {
        name: name || id,
        version: "0.1.0",
        description: "Starter plugin scaffold",
        tools: [
          {
            id: "hello",
            name: "Hello Tool",
            exec: "bash",
            args: ["tools/hello.sh"],
            allowUserArgs: false,
          },
        ],
      };
      await writeFile(path.join(pluginDir, "plugin.json"), JSON.stringify(manifest, null, 2), "utf-8");
      await writeFile(
        path.join(pluginDir, "README.md"),
        `# ${name || id}\n\nStarter plugin scaffold.\n\n- Edit \`plugin.json\` to define tools.\n- Add scripts under \`tools/\`.\n`,
        "utf-8",
      );
      await writeFile(
        path.join(toolsDir, "hello.sh"),
        "#!/bin/bash\nset -euo pipefail\necho \"Hello from plugin template\"\n",
        "utf-8",
      );
      try {
        await chmod(path.join(toolsDir, "hello.sh"), 0o755);
      } catch {
        // best effort
      }
      res.json({ success: true, id, pluginDir });
    } catch (error: any) {
      if (String(error?.message || "").toLowerCase().includes("invalid plugin id")) {
        return res.status(400).json({ success: false, error: error.message });
      }
      res.status(500).json({ success: false, error: error?.message || "Failed to create plugin template" });
    }
  });

  app.post("/api/plugins/sdk/validate", async (req, res) => {
    try {
      const id = normalizePluginId(req.body?.id);
      if (!id) return res.status(400).json({ success: false, error: "id is required" });
      const pluginDir = path.join(PLUGINS_DIR, id);
      const manifestPath = path.join(pluginDir, "plugin.json");
      if (!existsSync(manifestPath)) return res.status(404).json({ success: false, error: "plugin manifest not found" });
      const raw = await readFile(manifestPath, "utf-8");
      const manifest = JSON.parse(raw);
      const errors: string[] = [];
      const warnings: string[] = [];
      if (!String(manifest?.name || "").trim()) errors.push("name is required");
      if (!String(manifest?.version || "").trim()) errors.push("version is required");
      const tools = Array.isArray(manifest?.tools) ? manifest.tools : [];
      if (!tools.length) warnings.push("no tools defined");
      for (const tool of tools) {
        const tid = String(tool?.id || "").trim();
        const exec = String(tool?.exec || "").trim();
        if (!tid) errors.push("tool id missing");
        if (!exec) errors.push(`tool ${tid || "<unknown>"} missing exec`);
      }
      res.json({ success: errors.length === 0, id, errors, warnings, toolCount: tools.length });
    } catch (error: any) {
      if (String(error?.message || "").toLowerCase().includes("invalid plugin id")) {
        return res.status(400).json({ success: false, error: error.message });
      }
      res.status(500).json({ success: false, error: error?.message || "Plugin validation failed" });
    }
  });

  app.post("/api/plugins/sdk/package", async (req, res) => {
    try {
      const id = normalizePluginId(req.body?.id);
      if (!id) return res.status(400).json({ success: false, error: "id is required" });
      const pluginDir = path.join(PLUGINS_DIR, id);
      if (!existsSync(pluginDir)) return res.status(404).json({ success: false, error: "plugin not found" });
      const outDir = path.join(DATA_DIR, "plugins");
      mkdirSync(outDir, { recursive: true });
      const archivePath = path.join(outDir, `${id}-${Date.now()}.tar.gz`);
      const proc = spawn("tar", ["-czf", archivePath, "-C", PLUGINS_DIR, id], {
        cwd: process.cwd(),
        env: process.env,
        shell: false,
      });
      let err = "";
      proc.stderr.on("data", (d: Buffer) => (err += d.toString()));
      proc.on("close", (code) => {
        if (code !== 0 || !existsSync(archivePath)) {
          return res.status(500).json({ success: false, error: err || "Failed to package plugin" });
        }
        return res.json({ success: true, id, archivePath });
      });
    } catch (error: any) {
      if (String(error?.message || "").toLowerCase().includes("invalid plugin id")) {
        return res.status(400).json({ success: false, error: error.message });
      }
      res.status(500).json({ success: false, error: error?.message || "Plugin packaging failed" });
    }
  });
}
