import { randomBytes } from "crypto";
import { renameSync, rmSync, writeFileSync } from "fs";

/**
 * Write a file so that readers see either the old contents or the new
 * contents, never a half-written file: write a temporary file next to the
 * target, then rename it over the target (rename is atomic on one filesystem).
 * A crash or full disk mid-write leaves the previous file intact.
 */
export function writeFileAtomicSync(file: string, contents: string, options: { mode?: number } = {}): void {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, contents, { encoding: "utf-8", mode: options.mode });
    renameSync(tmp, file);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}
