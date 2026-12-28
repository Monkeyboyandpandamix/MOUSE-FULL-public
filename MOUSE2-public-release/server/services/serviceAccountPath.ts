import path from "node:path";
import { statSync } from "node:fs";

/**
 * Checks a Firebase service-account path supplied from the dashboard.
 *
 * The server reads and JSON-parses this file, and Node's JSON.parse error
 * quotes the start of the input. Without a check, an admin session (or a
 * stolen one) could point it at any file the server can read and get part of
 * it back in the health probe. Only absolute paths to existing `.json`
 * regular files are accepted.
 *
 * Returns null when the path is acceptable, otherwise a reason.
 */
export function serviceAccountPathError(value: string | null | undefined): string | null {
  if (value == null || value === "") return null;
  if (typeof value !== "string") return "serviceAccountPath must be a string";
  if (value.includes("\0")) return "serviceAccountPath contains a NUL byte";
  if (!path.isAbsolute(value)) return "serviceAccountPath must be an absolute path";
  if (path.extname(value).toLowerCase() !== ".json") return "serviceAccountPath must name a .json file";
  try {
    const st = statSync(value);
    if (!st.isFile()) return "serviceAccountPath is not a regular file";
    if (st.size > 64 * 1024) return "serviceAccountPath is larger than a service-account key (64 KiB)";
  } catch {
    return "serviceAccountPath does not exist or cannot be read";
  }
  return null;
}

/** JSON.parse without echoing any of the input in the error (Node quotes it). */
export function parseServiceAccountJson(raw: string, source: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(`Firebase service account from ${source} is not valid JSON`);
  }
}
