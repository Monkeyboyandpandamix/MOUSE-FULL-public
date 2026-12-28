import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { isInsideMediaStaging } from "../../server/services/mediaStaging";
import { patchSchema, updateFlightSessionSchema, updateMissionSchema, updateDroneSchema } from "../../shared/schema";

const root = mkdtempSync(path.join(os.tmpdir(), "mouse-staging-"));
const staging = path.join(root, "media_staging");
test.after(() => rmSync(root, { recursive: true, force: true }));

test("media backlog reads only files the server staged itself", () => {
  mkdirSync(staging);
  const inside = path.join(staging, "123-photo.jpg");
  writeFileSync(inside, "jpeg");
  const outside = path.join(root, "auth_users.json");
  writeFileSync(outside, "{}");
  const link = path.join(staging, "link.jpg");
  symlinkSync(outside, link);

  assert.equal(isInsideMediaStaging(inside, staging), true);
  assert.equal(isInsideMediaStaging(outside, staging), false);
  assert.equal(isInsideMediaStaging(path.join(staging, "..", "auth_users.json"), staging), false);
  assert.equal(isInsideMediaStaging(link, staging), false, "a symlink out of the folder");
  assert.equal(isInsideMediaStaging(staging, staging), false, "the folder itself");
  assert.equal(isInsideMediaStaging("/etc/passwd", staging), false);
  assert.equal(isInsideMediaStaging(path.join(staging, "missing.jpg"), staging), false);
  for (const bad of [null, undefined, 42, "", inside + "\0"]) assert.equal(isInsideMediaStaging(bad, staging), false);
});

test("PATCH schemas fill in no defaults and drop unknown keys", () => {
  const s = patchSchema(z.object({ a: z.string().default("x"), b: z.number() }));
  assert.deepEqual(s.parse({ b: 1, id: "nope" }), { b: 1 });
  assert.deepEqual(s.parse({}), {});
  assert.throws(() => s.parse({ a: 5 }));
  // The real ones: an edit that does not mention status leaves it alone.
  assert.equal("status" in updateFlightSessionSchema.parse({ notes: "n" }), false);
  assert.equal("status" in updateMissionSchema.parse({ name: "m" }), false);
  assert.deepEqual(updateDroneSchema.parse({ name: "d" }), { name: "d" });
});
