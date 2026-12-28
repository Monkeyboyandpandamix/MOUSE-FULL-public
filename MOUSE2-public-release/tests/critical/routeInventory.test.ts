/**
 * RI-SEC10: every /api route registered in the server must have an explicit
 * authorization decision. A route that falls through to the deny-by-default
 * permission fails this test, so new routes cannot silently become
 * "any signed-in user" or "admin-only by accident".
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import {
  apiPermissionForRequest,
  DEFAULT_UNMAPPED_PERMISSION,
  PUBLIC_API_PATHS,
} from "../../server/routes/middleware";

const ROOT = path.resolve(import.meta.dirname, "../..");
const ROUTE_FILES = ["server/routes.ts", ...readdirSync(path.join(ROOT, "server/routes")).filter((f) => f.endsWith(".ts")).map((f) => `server/routes/${f}`)];
const ROUTE_RE = /app\.(get|post|put|patch|delete)\(\s*["'`](\/api\/[^"'`]+)["'`]/g;

/** Routes whose permission really is the deny-by-default value, on purpose. */
const INTENTIONALLY_DEFAULT = new Set<string>([]);

function inventory(): Array<{ method: string; route: string; file: string }> {
  const out: Array<{ method: string; route: string; file: string }> = [];
  for (const f of ROUTE_FILES) {
    const src = readFileSync(path.join(ROOT, f), "utf8");
    for (const m of src.matchAll(ROUTE_RE)) out.push({ method: m[1].toUpperCase(), route: m[2], file: f });
  }
  return out;
}

test("RI-SEC10: route inventory is non-trivial", () => {
  assert.ok(inventory().length > 200);
});

test("RI-SEC10: every /api route has an explicit authorization rule", () => {
  const unmapped: string[] = [];
  for (const { method, route, file } of inventory()) {
    const concrete = route.replace(/:[A-Za-z_]+/g, "x");
    if (PUBLIC_API_PATHS.has(concrete)) continue;
    // A rule that maps to the same permission as the default must be written out
    // in middleware.ts; otherwise the route is relying on the fall-through.
    const perm = apiPermissionForRequest(concrete, method, {});
    if (perm !== DEFAULT_UNMAPPED_PERMISSION) continue;
    const key = `${method} ${route}`;
    if (INTENTIONALLY_DEFAULT.has(key)) continue;
    if (!hasSpecificRule(concrete)) unmapped.push(`${key} (${file})`);
  }
  assert.deepEqual(unmapped, [], `Unmapped routes:\n${unmapped.join("\n")}`);
});

/** True when the middleware has a rule naming this path (prefix or exact) other than the default. */
function hasSpecificRule(apiPath: string): boolean {
  const src = readFileSync(path.join(ROOT, "server/routes/middleware.ts"), "utf8");
  const p = apiPath.toLowerCase();
  const literals = Array.from(src.matchAll(/"(\/api\/[^"]*)"/g)).map((m) => m[1]);
  return literals.some((lit) => p === lit || (lit.endsWith("/") && p.startsWith(lit)) || p.startsWith(lit + "/"));
}

test("RI-SEC10: unknown /api paths are denied by default, not open to viewers", () => {
  assert.equal(apiPermissionForRequest("/api/brand-new-endpoint", "POST", {}), DEFAULT_UNMAPPED_PERMISSION);
  assert.equal(apiPermissionForRequest("/api/brand-new-endpoint", "GET", {}), DEFAULT_UNMAPPED_PERMISSION);
});

test("RI-SEC10: previously unguarded high-impact routes now need a permission", () => {
  for (const p of ["/api/firmware/flash", "/api/firmware/recover-bootloader", "/api/firmware/catalog/install", "/api/firmware/catalog"]) {
    assert.equal(apiPermissionForRequest(p, "POST", {}), "system_settings", p);
  }
  assert.equal(apiPermissionForRequest("/api/terminal-commands", "PUT", {}), "run_terminal");
  assert.equal(apiPermissionForRequest("/api/terminal-commands", "GET", {}), null);
  assert.equal(apiPermissionForRequest("/api/app-config/x", "PUT", {}), "system_settings");
  assert.equal(apiPermissionForRequest("/api/app-config", "GET", {}), null);
  assert.equal(apiPermissionForRequest("/api/commands", "GET", {}), "view_telemetry");
  assert.equal(apiPermissionForRequest("/api/messages", "POST", {}), null, "chat stays open to signed-in users");
});
