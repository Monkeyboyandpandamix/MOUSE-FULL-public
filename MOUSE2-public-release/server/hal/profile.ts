/**
 * Per-drone hardware profiles (HAL): versioning and how they meet capabilities.
 */
import {
  HARDWARE_PROFILE_SCHEMA_VERSION,
  hardwareProfileSchema,
  type HardwareProfile,
} from "@shared/hardwareProfile";
import { capabilitiesFor, type AutopilotCapabilities, type AutopilotId } from "./capabilities";
import type { FirmwareInfo, VehicleIdentity } from "./types";

export class HardwareProfileConflictError extends Error {
  constructor(readonly expected: number, readonly actual: number) {
    super(`hardware profile changed since it was read (revision ${actual}, request was based on ${expected})`);
    this.name = "HardwareProfileConflictError";
  }
}

/**
 * Reads a stored profile. Returns null for none, for one in a format newer
 * than this server knows, and for one that no longer parses: an unreadable
 * profile is treated as no profile, never guessed at.
 */
export function readHardwareProfile(raw: unknown): HardwareProfile | null {
  if (raw === null || raw === undefined || typeof raw !== "object") return null;
  const version = Number((raw as Record<string, unknown>).schemaVersion);
  if (!Number.isInteger(version) || version > HARDWARE_PROFILE_SCHEMA_VERSION) return null;
  // Future formats migrate here, oldest first (v1 -> v2 -> ...). v1 is the first.
  const parsed = hardwareProfileSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/**
 * The profile to store when a client sends `next` and the drone holds
 * `previous`. The server owns `revision` and `updatedAt`: revision goes up by
 * one per change. When the client says which revision it read and that is
 * not the stored one, the write is refused (HardwareProfileConflictError).
 * `null` clears the profile.
 */
export function stampHardwareProfile(
  next: HardwareProfile | null,
  previous: unknown,
  now: Date = new Date(),
): HardwareProfile | null {
  if (next === null) return null;
  const prev = readHardwareProfile(previous);
  const storedRevision = prev?.revision ?? 0;
  if (next.revision !== undefined && next.revision !== storedRevision) {
    throw new HardwareProfileConflictError(next.revision, storedRevision);
  }
  return { ...next, schemaVersion: HARDWARE_PROFILE_SCHEMA_VERSION, revision: storedRevision + 1, updatedAt: now.toISOString() };
}

/**
 * A profile describing what a heartbeat said, or null when it was not from a
 * flight controller. With firmware info whose version the vehicle reported
 * (AUTOPILOT_VERSION), `firmwareVersion` records it ("4.7.3", or "4.7.3-beta"
 * for a non-official build); a version the vehicle did not report is left out.
 */
export function profileFromIdentity(
  identity: VehicleIdentity,
  now: Date = new Date(),
  firmware?: Pick<FirmwareInfo, "version" | "versionType"> | null,
): HardwareProfile | null {
  if (!identity.autopilot) return null;
  const profile: HardwareProfile = {
    schemaVersion: HARDWARE_PROFILE_SCHEMA_VERSION,
    autopilot: identity.autopilot,
    source: "heartbeat",
    mavType: identity.mavType,
    detectedAt: now.toISOString(),
  };
  if (firmware?.version) {
    profile.firmwareVersion =
      firmware.versionType && firmware.versionType !== "official" ? `${firmware.version}-${firmware.versionType}` : firmware.version;
  }
  return profile;
}

/** The autopilot a drone's stored profile names, or null. */
export function autopilotOfDrone(drone: { hardwareProfile?: unknown } | null | undefined): AutopilotId | null {
  return readHardwareProfile(drone?.hardwareProfile)?.autopilot ?? null;
}

export function capabilitiesOfDrone(drone: { hardwareProfile?: unknown } | null | undefined): AutopilotCapabilities | null {
  const id = autopilotOfDrone(drone);
  return id ? capabilitiesFor(id) : null;
}
