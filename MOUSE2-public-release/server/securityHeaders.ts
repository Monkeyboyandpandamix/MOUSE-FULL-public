import type { Request, Response, NextFunction, Express } from "express";

/**
 * Baseline HTTP hardening without new dependencies (AUD-SEC-009).
 *
 * The CSP is intentionally limited to directives that cannot break the map
 * tiles, TF.js model downloads, Firebase and Google APIs the SPA loads from
 * third-party origins: it blocks clickjacking, plugin content, <base> hijacking
 * and cross-origin form posts. A full script/connect-src policy is tracked in
 * REMAINING_ISSUES.md because it needs an inventory of every external origin.
 */
export const SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "SAMEORIGIN",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Permissions-Policy": "camera=(self), microphone=(self), geolocation=(self), gamepad=(self), payment=(), usb=()",
  "Content-Security-Policy": "frame-ancestors 'self'; base-uri 'self'; object-src 'none'; form-action 'self'",
};

/**
 * RI-SEC9: full policy from an inventory of the origins the client uses
 * (map tiles, Firebase/Google, TF.js and COCO-SSD models, CDNs, open-meteo,
 * ArduPilot firmware). Sent as Content-Security-Policy-Report-Only by default,
 * with violations posted to /api/csp-report, so a missed origin is logged
 * instead of breaking the app. Set CSP_ENFORCE=1 to enforce it once the
 * reports are clean (RI-SEC9b: verified clean under enforcement across every
 * panel and a real OCR pass). Extra origins: CSP_EXTRA_CONNECT_SRC (space-separated).
 */
export function fullContentSecurityPolicy(extraConnect = String(process.env.CSP_EXTRA_CONNECT_SRC || "").trim()): string {
  const tiles = "https://*.tile.openstreetmap.org https://*.basemaps.cartocdn.com https://server.arcgisonline.com";
  const google = "https://*.googleapis.com https://*.gstatic.com https://*.firebaseio.com wss://*.firebaseio.com https://*.firebaseapp.com https://accounts.google.com";
  const models = "https://storage.googleapis.com https://tfhub.dev https://www.kaggle.com https://raw.githubusercontent.com";
  const cdns = "https://cdnjs.cloudflare.com https://unpkg.com https://cdn.jsdelivr.net";
  return [
    "default-src 'self'",
    `script-src 'self' 'wasm-unsafe-eval' ${cdns} https://apis.google.com https://www.gstatic.com`,
    `style-src 'self' 'unsafe-inline' https://fonts.googleapis.com ${cdns}`,
    "font-src 'self' data: https://fonts.gstatic.com",
    "img-src 'self' data: blob: https:",
    "media-src 'self' blob: mediastream:",
    // data: is for tesseract-core's worker, which fetch()es its inline wasm.
    `connect-src 'self' data: ws: wss: ${google} ${models} ${tiles} ${cdns} https://api.open-meteo.com https://firmware.ardupilot.org${extraConnect ? " " + extraConnect : ""}`,
    "worker-src 'self' blob:",
    "frame-src 'self' https://*.firebaseapp.com https://accounts.google.com",
    "frame-ancestors 'self'",
    "base-uri 'self'",
    "object-src 'none'",
    "form-action 'self'",
    "report-uri /api/csp-report",
  ].join("; ");
}

export function securityHeaders(req: Request, res: Response, next: NextFunction): void {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
  const isApi = String(req.path || "").toLowerCase().startsWith("/api/");
  if (!isApi) {
    if (process.env.CSP_ENFORCE === "1") res.setHeader("Content-Security-Policy", fullContentSecurityPolicy());
    else res.setHeader("Content-Security-Policy-Report-Only", fullContentSecurityPolicy());
  }
  if (req.secure) res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  if (isApi) res.setHeader("Cache-Control", "no-store");
  next();
}

/**
 * Configure proxy trust from TRUST_PROXY (e.g. "1" for one hop such as Cloud
 * Run / App Hosting, or "loopback"). Left off by default so X-Forwarded-For
 * cannot be spoofed to evade the per-IP login rate limiter.
 */
export function applyServerHardening(app: Express): void {
  app.disable("x-powered-by");
  const trust = String(process.env.TRUST_PROXY || "").trim();
  if (trust) {
    const asNum = Number(trust);
    app.set("trust proxy", Number.isInteger(asNum) ? asNum : trust === "true" ? 1 : trust);
  }
  app.use(securityHeaders);
}

/** Bounded logging of CSP violation reports (public endpoint; browsers send no token). */
let cspReportWindow = { start: 0, count: 0 };
export function handleCspReport(req: Request, res: Response): void {
  const now = Date.now();
  if (now - cspReportWindow.start > 60_000) cspReportWindow = { start: now, count: 0 };
  if (cspReportWindow.count++ < 20) {
    const body: any = (req as any).body || {};
    const r = body["csp-report"] || body;
    const blocked = String(r["blocked-uri"] || r.blockedURL || "").slice(0, 200);
    const directive = String(r["violated-directive"] || r.effectiveDirective || "").slice(0, 80);
    const rawSource = String(r["source-file"] || r.sourceFile || "").slice(0, 200);
    // Keep only origin + path: a source URL could carry a query string.
    const source = rawSource.replace(/[?#].*$/, "");
    const line = Number(r["line-number"] ?? r.lineNumber);
    const where = source ? ` at ${source}${Number.isFinite(line) ? `:${line}` : ""}` : "";
    console.warn(`[csp] ${directive} blocked ${blocked}${where}`);
  }
  res.status(204).end();
}
