/**
 * Client for the AI follow routes (server/routes/follow.ts). The follow loop
 * itself runs in scripts/companion/follow (onboard, or spawned by the server
 * in ground-station mode); this only starts/stops it and reads its status,
 * which also arrives over the WebSocket as `follow_status` (re-dispatched by
 * TopBar as the window event "follow-status").
 */
import { useEffect, useState } from "react";
import { apiFetch } from "@/lib/api";

export type FollowMode = "ground" | "companion";

export interface FollowStartOptions {
  mode: FollowMode;
  connectionString?: string;
  droneId?: string;
  cameraSource: string;
  hfovDeg?: number;
  cameraPitchDeg?: number;
  gimbal?: "auto" | "v2" | "mount" | "none";
  detectorBackend?: "auto" | "ultralytics" | "onnxruntime" | "opencv" | "tflite";
  model?: string;
  targetClass: "any" | "person" | "vehicle";
  standoffM: number;
  heightM?: number;
  maxSpeedMps?: number;
  leashDistanceM?: number;
  leashAltitudeM?: number;
  operator?: { lat: number; lon: number } | null;
  lostAction?: "hover" | "rtl" | "land" | "loiter" | "hold";
  /** Video lost while following: hover, then RTL after this many seconds (server default 300). */
  videoLostRtlS?: number;
}

/** PX4 refused follow because of its offboard-loss action (scripts/companion/follow/vehicle_px4.py offboard_loss_fix). */
export interface Px4OffboardLossFix {
  param: "COM_OBL_RC_ACT";
  current: number;
  currentName?: string;
  fixValue: number;
  fixName?: string;
}

export interface FollowTrack {
  id: number;
  label: string;
  category: string;
  confidence: number;
  bbox: [number, number, number, number];
  predicted: boolean;
}

export interface FollowSession {
  sessionId: string;
  mode: FollowMode;
  connectionString: string;
  droneId?: string;
  running: boolean;
  state: string;
  reason?: string;
  linkError?: string;
  last?: {
    state?: string;
    reason?: string;
    hovering?: boolean;
    lostForS?: number;
    /** Video lost while following (owner decision 2026-12-08): hovering, RTL at rtlInS unless cancelled. */
    videoLost?: { forS?: number; rtlAfterS?: number; rtlInS?: number | null; rtlCancelled?: boolean };
    error?: string;
    px4OffboardLoss?: Px4OffboardLossFix;
    identity?: { reacquired?: number; rejected?: number; lastReject?: string };
    distanceToTargetM?: number;
    distanceFromLeashCentreM?: number;
    target?: { trackId?: number | null; label?: string; ageS?: number };
    tracks?: FollowTrack[];
    lockedTrackId?: number | null;
    gimbal?: string;
    detector?: string;
    heightSource?: string;
    camera?: { videoAgeS?: number | null; fps?: number };
    vehicle?: { mode?: string; relAlt?: number; battery?: number | null };
  } | null;
}

export function buildFollowStartBody(o: FollowStartOptions): Record<string, unknown> {
  const body: Record<string, unknown> = {
    mode: o.mode,
    connectionString: o.connectionString || "",
    camera: {
      source: o.cameraSource,
      ...(o.hfovDeg ? { hfovDeg: o.hfovDeg } : {}),
      ...(o.cameraPitchDeg !== undefined ? { pitchDeg: o.cameraPitchDeg } : {}),
      gimbal: o.gimbal ?? "auto",
    },
    detector: { backend: o.detectorBackend ?? "auto", ...(o.model ? { model: o.model } : {}) },
    target: { class: o.targetClass },
    standoffM: o.standoffM,
    leash: {
      maxDistanceM: o.leashDistanceM ?? 300,
      maxAltitudeM: o.leashAltitudeM ?? 100,
      ...(o.operator ? { operatorLat: o.operator.lat, operatorLon: o.operator.lon } : {}),
    },
  };
  if (o.droneId) body.droneId = o.droneId;
  if (o.heightM) body.heightM = o.heightM;
  if (o.maxSpeedMps) body.maxSpeedMps = o.maxSpeedMps;
  if (o.lostAction) body.lostAction = o.lostAction;
  if (o.videoLostRtlS) body.videoLostRtlS = o.videoLostRtlS;
  return body;
}

export const followApi = {
  start: (o: FollowStartOptions) =>
    apiFetch<{ success: boolean; session: FollowSession }>("/api/follow/start", {
      method: "POST",
      body: JSON.stringify(buildFollowStartBody(o)),
    }),
  stop: (mode: FollowMode, connectionString?: string) =>
    apiFetch<{ success: boolean; stopped?: boolean }>("/api/follow/stop", {
      method: "POST",
      body: JSON.stringify({ mode, connectionString: connectionString || "" }),
    }),
  select: (mode: FollowMode, connectionString: string | undefined, sel: { trackId: number } | { x: number; y: number }) =>
    apiFetch<{ success: boolean }>("/api/follow/select", {
      method: "POST",
      body: JSON.stringify({ mode, connectionString: connectionString || "", ...sel }),
    }),
  status: () => apiFetch<{ success: boolean; sessions: FollowSession[] }>("/api/follow/status"),
  /** PX4: set COM_OBL_RC_ACT to Hold (5) while disarmed, read back (system_settings). */
  px4OffboardLossHold: (connectionString: string) =>
    apiFetch<{ success: boolean; previous?: number; value?: number; error?: string }>("/api/follow/px4-offboard-loss-hold", {
      method: "POST",
      body: JSON.stringify({ connectionString }),
    }),
};

/** m:ss for a countdown in seconds. */
export function formatMinSec(totalS: number): string {
  const s = Math.max(0, Math.ceil(totalS));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** Operator-facing wording for a follow state (+ reason). */
export function followStateLabel(
  state: string | undefined,
  reason?: string,
  last?: FollowSession["last"],
): { text: string; tone: "ok" | "warn" | "bad" | "idle" } {
  switch (state) {
    case "starting":
      return { text: "Starting", tone: "idle" };
    case "acquiring":
      return { text: "Looking for target", tone: "warn" };
    case "following":
      return { text: "Following", tone: "ok" };
    case "leash_limit":
      return { text: `Leash limit (${reason || "distance"}) — holding at the boundary`, tone: "warn" };
    case "geofence_hold":
      return { text: `Geofence — holding outside ${reason || "zone"}`, tone: "warn" };
    case "target_lost":
      if (reason === "video_lost") {
        const v = last?.videoLost;
        if (v?.rtlCancelled) return { text: "Video lost — hovering (RTL cancelled by the operator)", tone: "bad" };
        if (typeof v?.rtlInS === "number") return { text: `Video lost — hovering, RTL in ${formatMinSec(v.rtlInS)}`, tone: "bad" };
        return { text: "Video lost — hovering, returning home if the camera does not come back", tone: "bad" };
      }
      return { text: "Target lost — hovering, looking for it", tone: "warn" };
    case "searching":
      return { text: "Target lost — hovering, looking for it", tone: "warn" };
    case "returning":
      return { text: `Returning (${(reason || "").replace(/_/g, " ")})`, tone: "bad" };
    case "stopped": {
      const r = reason || "";
      if (r === "pilot_override") return { text: "Stopped: pilot override (mode changed)", tone: "bad" };
      if (r === "operator") return { text: "Stopped by operator — holding", tone: "idle" };
      if (r === "setup_failed" && last?.error) return { text: `Not started: ${last.error}`, tone: "bad" };
      return { text: `Stopped: ${r.replace(/_/g, " ") || "ended"}`, tone: "bad" };
    }
    default:
      return { text: "Not following", tone: "idle" };
  }
}

/** True while the follow program hovers waiting for the lost target to reappear. */
export function followIsHovering(state: string | undefined): boolean {
  return state === "target_lost" || state === "searching";
}

/** Latest follow session status (WebSocket pushes, with one initial fetch). */
export function useFollowStatus(): FollowSession | null {
  const [session, setSession] = useState<FollowSession | null>(null);
  useEffect(() => {
    let alive = true;
    followApi
      .status()
      .then((r) => {
        if (!alive) return;
        const running = r.sessions?.find((s) => s.running) ?? r.sessions?.[r.sessions.length - 1] ?? null;
        setSession(running);
      })
      .catch(() => undefined);
    const onStatus = (e: Event) => setSession((e as CustomEvent).detail as FollowSession);
    window.addEventListener("follow-status", onStatus);
    return () => {
      alive = false;
      window.removeEventListener("follow-status", onStatus);
    };
  }, []);
  return session;
}
