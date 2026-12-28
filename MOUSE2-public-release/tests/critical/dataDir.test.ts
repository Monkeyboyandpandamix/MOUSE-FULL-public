/**
 * Every server module stores files under one directory, resolveDataDir()
 * (DATA_DIR or ./data). routes.ts and four other modules used to hard-code
 * ./data, so with DATA_DIR set the state was split: runtime state, the no-fly
 * override audit log, firmware, geotag and plugin output stayed in ./data
 * (outside pathGuard's allowed root), and dataflash logs were downloaded to
 * one directory and listed from the other.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { resolveDataDir } from "../../server/dataDir";

function serverFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = path.join(dir, n);
    return statSync(p).isDirectory() ? serverFiles(p) : p.endsWith(".ts") ? [p] : [];
  });
}

test("resolveDataDir honours DATA_DIR and defaults to ./data, always absolute", () => {
  const saved = process.env.DATA_DIR;
  try {
    delete process.env.DATA_DIR;
    assert.equal(resolveDataDir(), path.resolve(process.cwd(), "data"));
    process.env.DATA_DIR = "/srv/mouse";
    assert.equal(resolveDataDir(), "/srv/mouse");
    process.env.DATA_DIR = "rel/dir";
    assert.equal(resolveDataDir(), path.resolve(process.cwd(), "rel/dir"));
  } finally {
    if (saved === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = saved;
  }
});

test("no server module picks its own data directory", () => {
  const offenders: string[] = [];
  for (const f of serverFiles(path.resolve("server"))) {
    if (f.endsWith(`${path.sep}dataDir.ts`)) continue;
    const src = readFileSync(f, "utf8");
    src.split("\n").forEach((line, i) => {
      if (/process\.env\.DATA_DIR|["']\.\/data["']|cwd\(\),\s*["']data["']/.test(line)) {
        offenders.push(`${path.relative(process.cwd(), f)}:${i + 1}: ${line.trim()}`);
      }
    });
  }
  assert.deepEqual(offenders, []);
});
