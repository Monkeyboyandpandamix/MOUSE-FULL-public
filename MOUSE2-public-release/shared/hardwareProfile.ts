import { z } from "zod";

/**
 * Per-drone hardware profile, stored with the drone record (`drone.hardwareProfile`).
 *
 * Two version numbers:
 * - `schemaVersion`: the format of this object. A server refuses a profile
 *   written by a newer format than it knows (see server/hal/profile.ts).
 * - `revision`: bumped by the server on every change of the profile; a client
 *   that sends the revision it read gets 409 if someone changed it since.
 *
 * Capabilities (mission rules) are not stored: they follow from `autopilot`
 * through server/hal/autopilot-capabilities.json, so a rule fix reaches every
 * drone without rewriting its profile.
 */
export const HARDWARE_PROFILE_SCHEMA_VERSION = 1;

export const hardwareProfileAutopilot = z.enum(["ardupilot", "px4", "generic"]);

export const hardwareProfileSchema = z.object({
  schemaVersion: z.literal(HARDWARE_PROFILE_SCHEMA_VERSION),
  /** Server-assigned; on input, the revision the client last read (optional). */
  revision: z.number().int().min(0).optional(),
  autopilot: hardwareProfileAutopilot,
  /** How the autopilot was learned: typed by an operator or read from a heartbeat. */
  source: z.enum(["manual", "heartbeat"]).default("manual"),
  /** MAV_TYPE from the heartbeat (2 = quadrotor, ...). */
  mavType: z.number().int().min(0).max(255).nullable().optional(),
  /** Free text, e.g. "CubeOrange+", "Pixhawk 6C". */
  flightController: z.string().trim().max(64).nullable().optional(),
  firmwareVersion: z.string().trim().max(64).nullable().optional(),
  detectedAt: z.string().max(40).nullable().optional(),
  /** Server-assigned. */
  updatedAt: z.string().max(40).optional(),
}).strict();

export type HardwareProfile = z.infer<typeof hardwareProfileSchema>;
