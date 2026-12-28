import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseServiceAccountJson, serviceAccountPathError } from "../../server/services/serviceAccountPath";

const dir = mkdtempSync(path.join(os.tmpdir(), "mouse-sa-"));
test.after(() => rmSync(dir, { recursive: true, force: true }));

test("service-account path: only absolute paths to existing small .json files", () => {
  const good = path.join(dir, "key.json");
  writeFileSync(good, "{}");
  const notJson = path.join(dir, "passwd");
  writeFileSync(notJson, "root:x:0:0");
  const big = path.join(dir, "big.json");
  writeFileSync(big, "x".repeat(65 * 1024));
  mkdirSync(path.join(dir, "folder.json"));

  assert.equal(serviceAccountPathError(null), null);
  assert.equal(serviceAccountPathError(""), null);
  assert.equal(serviceAccountPathError(good), null);
  assert.match(serviceAccountPathError("key.json")!, /absolute/);
  assert.match(serviceAccountPathError(notJson)!, /\.json/);
  assert.match(serviceAccountPathError("/etc/passwd")!, /\.json/);
  assert.match(serviceAccountPathError(path.join(dir, "missing.json"))!, /does not exist/);
  assert.match(serviceAccountPathError(path.join(dir, "folder.json"))!, /regular file/);
  assert.match(serviceAccountPathError(big)!, /larger/);
  assert.match(serviceAccountPathError(good + "\0")!, /NUL/);
});

test("service-account JSON errors never quote the input", () => {
  const secret = "root:x:0:0:SECRET-CONTENT";
  assert.throws(() => parseServiceAccountJson(secret, "test"), (e: Error) => {
    assert.ok(!e.message.includes("SECRET"), e.message);
    assert.ok(!e.message.includes("root"), e.message);
    return true;
  });
  assert.deepEqual(parseServiceAccountJson('{"a":1}', "test"), { a: 1 });
});
