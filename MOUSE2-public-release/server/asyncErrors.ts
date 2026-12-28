import type { Express, NextFunction, Request, Response } from "express";

/**
 * Express 4 does not notice when an async route handler's promise rejects: the
 * error is unhandled and the request hangs until the client times out. This
 * wraps every handler registered on `app` so a rejection is passed to
 * `next(err)` and answered by the error handler instead.
 *
 * Call it once, right after `express()`, before any route is registered.
 */
const PATCHED_METHODS = ["use", "all", "get", "post", "put", "patch", "delete", "options", "head"] as const;

type AnyHandler = (...args: any[]) => unknown;

function isMountable(fn: any): boolean {
  // A sub-app or router: Express mounts these specially, so leave them as they are.
  return typeof fn.handle === "function" || Array.isArray(fn.stack);
}

function forwardRejections(handler: unknown): unknown {
  if (Array.isArray(handler)) return handler.map(forwardRejections);
  if (typeof handler !== "function") return handler; // a path or path pattern
  const fn = handler as AnyHandler;
  // Four parameters marks an error handler; Express tells them apart by arity.
  if (fn.length >= 4 || isMountable(fn)) return fn;
  return function forwardingHandler(this: unknown, req: Request, res: Response, next: NextFunction) {
    const result = fn.call(this, req, res, next) as any;
    if (result && typeof result.then === "function") {
      result.then(undefined, (err: unknown) => next(err ?? new Error("Route handler failed")));
    }
    return result;
  };
}

export function forwardAsyncErrors(app: Express): void {
  for (const method of PATCHED_METHODS) {
    const original = (app as any)[method] as AnyHandler;
    (app as any)[method] = function patchedRegister(this: unknown, ...args: unknown[]) {
      // app.get("setting") reads a setting; it registers nothing.
      if (method === "get" && args.length === 1 && typeof args[0] === "string") return original.apply(this, args);
      return original.apply(this, args.map(forwardRejections));
    };
  }
}
