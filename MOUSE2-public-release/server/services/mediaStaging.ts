import path from "node:path";
import { realpathSync } from "node:fs";

/**
 * True when `candidate` is a file inside `stagingDir`, after resolving
 * symlinks on both sides.
 *
 * The offline media backlog stores a local file path and later reads that file
 * and uploads it to cloud storage. The path came from request bodies
 * (`POST /api/media` with `syncStatus: "pending"` copies `storagePath` into the
 * backlog, and `POST /api/backlog` takes `localFilePath` directly), so any
 * file the server could read could be uploaded to the bucket. Only files the
 * server staged itself (in `media_staging/`) may be read for upload.
 */
export function isInsideMediaStaging(candidate: unknown, stagingDir: string): boolean {
  if (typeof candidate !== "string" || !candidate || candidate.includes("\0")) return false;
  let real: string;
  let root: string;
  try {
    real = realpathSync(path.resolve(candidate));
    root = realpathSync(path.resolve(stagingDir));
  } catch {
    return false;
  }
  const rel = path.relative(root, real);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}
