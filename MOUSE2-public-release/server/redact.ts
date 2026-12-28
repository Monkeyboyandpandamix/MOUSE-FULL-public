import { createHash, timingSafeEqual } from "crypto";

/** Credential redaction helpers shared by API responses, logs and persisted state. */

export function redactCommand(cmd: string): string {
  if (!cmd || typeof cmd !== "string") return "";
  // Was anchored at ^, so "str2str -in ntrip://user:PASS@host" leaked the password (AUD-SEC-005).
  return cmd
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^:\/\s@]*:)([^@\s]+)(@)/gi, "$1****$3")
    .replace(/(--?pass(?:word)?[=\s]+)(\S+)/gi, "$1****");
}


/** Constant-time check of an `Authorization: Bearer <key>` header against ADMIN_API_KEY (RI-SEC5). */
export function bearerMatches(authHeader: unknown, expectedKey: string | undefined): boolean {
  if (!expectedKey) return false;
  const header = typeof authHeader === "string" ? authHeader : "";
  // Hash both sides so lengths match and the key length is not leaked by timing.
  const a = createHash("sha256").update(header).digest();
  const b = createHash("sha256").update(`Bearer ${expectedKey}`).digest();
  return timingSafeEqual(a, b);
}
