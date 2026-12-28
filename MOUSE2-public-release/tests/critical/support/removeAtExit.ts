import { rmSync } from "node:fs";

/**
 * Deletes a test's temporary data folder when its process exits.
 *
 * A route test's server leaves background work behind (delayed saves, storage
 * lock files, the cloud retry queue) that can still write into the folder for
 * a moment after the server closes. Deleting the folder then raced those
 * writes and failed with ENOTEMPTY on a slow machine (the coverage run). At
 * exit nothing else runs, so the delete cannot race; the route test files
 * exit right after their `after` hook.
 */
export function removeAtExit(dir: string): void {
  process.on("exit", () => {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      console.warn(`[test] could not remove ${dir}: ${(err as Error).message}`);
    }
  });
}
