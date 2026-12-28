import express from "express";

/**
 * Routes whose JSON body carries a whole file as base64: a firmware image, or
 * a recorded video or photo on its way to cloud storage. The 2 MB global
 * parser in app.ts skips them; each route parses its own body with the limit
 * below, after the auth gate has checked the session and permission, so an
 * unauthenticated request never gets a large body buffered.
 *
 * Base64 is a third larger than the file: 48 MB carries a 32 MB firmware image
 * (the catalog cap) and 64 MB a recording of about 48 MB.
 */
const LARGE_BODY_LIMITS: Readonly<Record<string, string>> = {
  "/api/firmware/flash": "48mb",
  "/api/firmware/recover-bootloader": "48mb",
  "/api/drive/upload": "64mb",
};

export const LARGE_BODY_PATHS: ReadonlySet<string> = new Set(Object.keys(LARGE_BODY_LIMITS));

/** The body parser for one of LARGE_BODY_PATHS, to mount on that route. */
export function largeJsonBody(routePath: keyof typeof LARGE_BODY_LIMITS & string) {
  const limit = LARGE_BODY_LIMITS[routePath];
  if (!limit) throw new Error(`${routePath} is not a large-body route`);
  return express.json({ limit });
}
