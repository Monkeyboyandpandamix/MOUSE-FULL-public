// Preloaded into every Node test process (see the test scripts in package.json).
//
// server/storage.ts and other modules read DATA_DIR once, when first imported.
// A test file that imports a route module at the top loads them before its
// harness sets a temporary DATA_DIR, so without this they wrote into the
// repository's own data/ folder. Every test process now starts with a
// throwaway DATA_DIR; tests that need their own still set it themselves.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// The test runner's own process loads this too and its children inherit its
// environment, so a dir made here (marked in MOUSE_TEST_DATA_DIR) is replaced
// with a fresh one in each test process. A DATA_DIR set by the user is kept.
if (!process.env.DATA_DIR || process.env.DATA_DIR === process.env.MOUSE_TEST_DATA_DIR) {
  const dir = mkdtempSync(path.join(tmpdir(), "mouse-test-data-"));
  process.env.DATA_DIR = dir;
  process.env.MOUSE_TEST_DATA_DIR = dir;
  process.on("exit", () => {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // best effort: the OS cleans its temp folder
    }
  });
}
