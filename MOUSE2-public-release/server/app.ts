import express, { type Express, type Request, type Response, type NextFunction } from "express";
import { createServer, type Server } from "http";
import { applyServerHardening, handleCspReport } from "./securityHeaders";
import { LARGE_BODY_PATHS } from "./largeBodyRoutes";
import { forwardAsyncErrors } from "./asyncErrors";

declare module "http" {
  interface IncomingMessage {
    rawBody: unknown;
  }
}

export function log(message: string, source = "express") {
  const formattedTime = new Date().toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
  });

  console.log(`${formattedTime} [${source}] ${message}`);
}

const SENSITIVE_LOG_KEY_RE = /pass(word)?|secret|token|auth|cookie|session|credential|api[-_]?key/i;

function sanitizeLogPayload(value: unknown, depth = 0): unknown {
  if (value == null) return value;
  if (depth > 4) return "[truncated]";

  if (Array.isArray(value)) {
    if (value.length > 20) {
      return [
        ...value.slice(0, 20).map((item) => sanitizeLogPayload(item, depth + 1)),
        `[+${value.length - 20} more]`,
      ];
    }
    return value.map((item) => sanitizeLogPayload(item, depth + 1));
  }

  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    const sanitized: Record<string, unknown> = {};
    for (const [key, raw] of entries) {
      if (SENSITIVE_LOG_KEY_RE.test(key)) {
        sanitized[key] = "[redacted]";
        continue;
      }
      sanitized[key] = sanitizeLogPayload(raw, depth + 1);
    }
    return sanitized;
  }

  if (typeof value === "string" && value.length > 500) {
    return `${value.slice(0, 500)}...[truncated]`;
  }

  return value;
}

/**
 * The Express app with every middleware and API route, but no static/Vite
 * front end and not listening: server/index.ts adds those, and tests mount it
 * on an ephemeral port (tests/critical/httpRoutes.test.ts).
 */
export async function createApp(): Promise<{ app: Express; httpServer: Server }> {
  const app = express();
  forwardAsyncErrors(app);
  applyServerHardening(app);
  const httpServer = createServer(app);

  // RI-SEC9: CSP violation reports (public; browsers send them without a session).
  app.post(
    "/api/csp-report",
    express.json({ type: ["application/csp-report", "application/reports+json", "application/json"], limit: "16kb" }),
    handleCspReport,
  );

  const generalJson = express.json({
    // Default is 100kb which is too small for legitimate payloads we accept,
    // notably license-plate captures (cap 1.5MB base64) and small mission
    // exports. Route-level Zod schemas still enforce their own per-field caps
    // so this just raises the body-parser ceiling.
    limit: "2mb",
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  });
  // File uploads (firmware, recordings) are parsed by their own routes, with a
  // larger limit, after the auth gate: see server/largeBodyRoutes.ts.
  app.use((req, res, next) =>
    LARGE_BODY_PATHS.has(String(req.path || "").toLowerCase()) ? next() : generalJson(req, res, next),
  );

  app.use(express.urlencoded({ extended: false, limit: "2mb" }));

  app.use((req, res, next) => {
    const start = Date.now();
    const path = req.path;
    let capturedJsonResponse: Record<string, any> | undefined = undefined;

    const originalResJson = res.json;
    res.json = function (bodyJson, ...args) {
      capturedJsonResponse = bodyJson;
      return originalResJson.apply(res, [bodyJson, ...args]);
    };

    res.on("finish", () => {
      const duration = Date.now() - start;
      if (path.startsWith("/api")) {
        let logLine = `${req.method} ${path} ${res.statusCode} in ${duration}ms`;
        const shouldLogResponseBody =
          process.env.NODE_ENV !== "production" &&
          capturedJsonResponse &&
          path !== "/api/auth/login" &&
          path !== "/api/auth/session";
        if (shouldLogResponseBody) {
          const sanitized = sanitizeLogPayload(capturedJsonResponse);
          const rendered = JSON.stringify(sanitized);
          logLine += ` :: ${rendered.length > 1500 ? `${rendered.slice(0, 1500)}...[truncated]` : rendered}`;
        }

        log(logLine);
      }
    });

    next();
  });

  // Run DB migrations before any DB access (needed for automation_recipes even when USE_DB is false)
  const { runMigrations } = await import("./db/migrate");
  runMigrations();
  const { registerRoutes } = await import("./routes");
  await registerRoutes(httpServer, app);

  // An /api path no route answered: a JSON 404, not the web app's index.html
  // (which a client would try to parse as JSON).
  app.use("/api", (req: Request, res: Response) => {
    res.status(404).json({ success: false, error: `No API route for ${req.method} ${req.baseUrl}${req.path}` });
  });

  app.use((err: any, req: Request, res: Response, next: NextFunction) => {
    console.error("[express]", req.method, req.originalUrl, err);
    // A response already under way cannot change status; Express closes it.
    if (res.headersSent) return next(err);
    const rawStatus = Number(err?.status || err?.statusCode);
    const status = rawStatus >= 400 && rawStatus < 600 ? rawStatus : 500;
    // Client errors (bad JSON, body too large) explain themselves; a 5xx
    // message can carry file paths or internals, so it stays in the log.
    const message = status < 500 && err?.message ? String(err.message) : "Internal Server Error";
    // `error` too: the client reads data.error (it saw only "Failed to ..." for a 413).
    res.status(status).json({ message, error: message });
  });

  return { app, httpServer };
}
