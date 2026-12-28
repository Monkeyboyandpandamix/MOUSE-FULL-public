import path from "path";

/**
 * The server's data directory: DATA_DIR if set, else ./data, as an absolute
 * path. Every module that stores files resolves it here, so a deployment that
 * sets DATA_DIR keeps all of its state (sessions, accounts, runtime state,
 * audit logs, downloaded logs, firmware) in one place, which is also the root
 * pathGuard allows.
 */
export function resolveDataDir(): string {
  return path.resolve(process.cwd(), process.env.DATA_DIR || "data");
}
