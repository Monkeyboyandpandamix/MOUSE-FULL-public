import { realpathSync, existsSync } from "fs";
import os from "os";
import path from "path";
import { resolveDataDir } from "./dataDir";

/**
 * Confine user-supplied filesystem paths (RI-SEC2, path traversal).
 *
 * Allowed roots: the data directory, plus MOUSE_FILE_ROOTS (path-delimited)
 * when set; otherwise the user's home directory and removable-media mount
 * points so a desktop GCS can still read an SD card. Symlinks are resolved,
 * and hidden path segments (.ssh, .config, ...) are refused.
 */
export function allowedFileRoots(): string[] {
  const dataDir = resolveDataDir();
  const env = String(process.env.MOUSE_FILE_ROOTS || "").trim();
  const extra = env
    ? env.split(path.delimiter).filter(Boolean)
    : [os.homedir(), "/Volumes", "/media", "/mnt", "/run/media"];
  return [dataDir, ...extra].map((r) => path.resolve(r));
}

export function resolveAllowedPath(
  input: string,
  opts: { extensions?: string[]; roots?: string[] } = {},
): string {
  const raw = String(input || "").trim();
  if (!raw) throw new Error("path is required");
  if (raw.includes("\0")) throw new Error("invalid path");
  const abs = path.resolve(raw);
  if (!existsSync(abs)) throw new Error("path does not exist");
  const real = realpathSync(abs);
  const roots = (opts.roots ?? allowedFileRoots()).filter(existsSync).map((r) => realpathSync(r));
  const root = roots.find((r) => real === r || real.startsWith(r.endsWith(path.sep) ? r : r + path.sep));
  if (!root) throw new Error("path is outside the allowed directories");
  const rel = path.relative(root, real);
  if (rel.split(path.sep).some((seg) => seg.startsWith("."))) throw new Error("hidden paths are not allowed");
  if (opts.extensions && !opts.extensions.includes(path.extname(real).toLowerCase())) {
    throw new Error(`file type must be one of ${opts.extensions.join(", ")}`);
  }
  return real;
}
