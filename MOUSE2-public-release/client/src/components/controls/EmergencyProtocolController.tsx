import { useEffect, useRef } from "react";
import { dispatchBackendCommand } from "@/lib/commandService";

interface TelemetryEvent {
  batteryPercent?: number;
  gpsStatus?: string;
  /** MAVLink GPS_FIX_TYPE from a real vehicle (0-1 none, 2 2D, 3 3D, 4+ DGPS/RTK). */
  gpsFixType?: number | string;
  source?: string;
}

/**
 * Whether this telemetry says the vehicle has a GPS fix good enough to fly home,
 * or undefined when it says nothing about GPS (keep the last answer).
 * COV7-FS-GPS: real-vehicle telemetry carries a numeric `gpsFixType` and no
 * `gpsStatus`, so only reading `gpsStatus` made every battery failsafe a LAND.
 * A numeric fix needs to be 3D or better: RTL needs a position and an altitude.
 */
export function gpsFixUsable(d: TelemetryEvent): boolean | undefined {
  if (typeof d.gpsStatus === "string" && d.gpsStatus) {
    return d.gpsStatus === "3d_fix" || d.gpsStatus === "2d_fix";
  }
  const fix = typeof d.gpsFixType === "string" ? Number(d.gpsFixType) : d.gpsFixType;
  if (typeof fix === "number" && Number.isFinite(fix)) return fix >= 3;
  return undefined;
}

interface LandingZoneEvent {
  safe: boolean;
  clearScore: number;
  blockedBy?: string[];
  roadRisk?: "low" | "medium" | "high" | "unknown";
}

const LOW_BATTERY_THRESHOLD = 18;
const CRITICAL_BATTERY_THRESHOLD = 10;
const ACTION_COOLDOWN_MS = 12000;

export function EmergencyProtocolController() {
  const armedRef = useRef(false);
  const batteryRef = useRef(100);
  const gpsOkRef = useRef(false);
  const telemetryTsRef = useRef(0);
  const landingZoneRef = useRef<LandingZoneEvent>({
    safe: false,
    clearScore: 0,
    blockedBy: [],
    roadRisk: "unknown",
  });
  const lastActionTsRef = useRef(0);

  const dispatchEmergencyCommand = async (commandType: "land" | "rtl") => {
    try {
      await dispatchBackendCommand({ commandType, timeoutMs: 15000 });
    } catch (error) {
      window.dispatchEvent(
        new CustomEvent("system-error", {
          detail: {
            id: `emergency-command-failed-${Date.now()}`,
            type: "critical",
            title: "Emergency Command Failed",
            message: error instanceof Error ? error.message : "Failed to dispatch emergency command",
            timestamp: new Date(),
          },
        }),
      );
    }
  };

  useEffect(() => {
    const onArm = (e: CustomEvent<{ armed: boolean }>) => {
      armedRef.current = Boolean(e.detail?.armed);
    };

    const onTelemetry = (e: CustomEvent<TelemetryEvent>) => {
      const d = e.detail || {};
      telemetryTsRef.current = Date.now();
      if (typeof d.batteryPercent === "number") {
        batteryRef.current = Math.max(0, Math.min(100, d.batteryPercent));
      }
      const gps = gpsFixUsable(d);
      if (gps !== undefined) gpsOkRef.current = gps;
    };

    const onLandingZone = (e: CustomEvent<LandingZoneEvent>) => {
      if (!e.detail) return;
      landingZoneRef.current = e.detail;
    };

    // A newly selected drone starts from "nothing known": the last drone's armed
    // state, battery and fix must not trigger a failsafe on this one.
    const onDroneSelected = () => {
      armedRef.current = false;
      batteryRef.current = 100;
      gpsOkRef.current = false;
      telemetryTsRef.current = 0;
      landingZoneRef.current = { safe: false, clearScore: 0, blockedBy: [], roadRisk: "unknown" };
    };

    window.addEventListener("drone-selected", onDroneSelected);
    window.addEventListener("arm-state-changed" as any, onArm);
    window.addEventListener("telemetry-update" as any, onTelemetry);
    window.addEventListener("landing-zone-update" as any, onLandingZone);
    return () => {
      window.removeEventListener("drone-selected", onDroneSelected);
      window.removeEventListener("arm-state-changed" as any, onArm);
      window.removeEventListener("telemetry-update" as any, onTelemetry);
      window.removeEventListener("landing-zone-update" as any, onLandingZone);
    };
  }, []);

  useEffect(() => {
    const timer = setInterval(() => {
      if (!armedRef.current) return;
      const now = Date.now();
      if (now - lastActionTsRef.current < ACTION_COOLDOWN_MS) return;

      const battery = batteryRef.current;
      const landing = landingZoneRef.current;
      const telemetryLost = now - telemetryTsRef.current > 5000;

      if (telemetryLost) {
        lastActionTsRef.current = now;
        window.dispatchEvent(
          new CustomEvent("system-error", {
            detail: {
              id: `telemetry-loss-${now}`,
              type: "critical",
              title: "Telemetry Link Lost",
              message: "No telemetry for 5s. Triggering autonomous safety recovery.",
              timestamp: new Date(),
            },
          }),
        );
        void dispatchEmergencyCommand("land");
        return;
      }

      if (battery <= CRITICAL_BATTERY_THRESHOLD) {
        lastActionTsRef.current = now;
        if (landing.safe && (landing.roadRisk === "low" || landing.roadRisk === "unknown")) {
          window.dispatchEvent(
            new CustomEvent("system-error", {
              detail: {
                id: `critical-battery-land-${now}`,
                type: "critical",
                title: "Critical Battery",
                message: `Battery at ${Math.round(battery)}%. Landing in detected clear zone.`,
                timestamp: new Date(),
              },
            }),
          );
          void dispatchEmergencyCommand("land");
        } else if (gpsOkRef.current) {
          void dispatchEmergencyCommand("rtl");
        } else {
          void dispatchEmergencyCommand("land");
        }
        return;
      }

      if (battery <= LOW_BATTERY_THRESHOLD) {
        lastActionTsRef.current = now;
        window.dispatchEvent(
          new CustomEvent("system-error", {
            detail: {
              id: `low-battery-${now}`,
              type: "warning",
              title: "Low Battery Failsafe",
              message: `Battery at ${Math.round(battery)}%. Executing autonomous recovery plan.`,
              timestamp: new Date(),
            },
          }),
        );
        if (gpsOkRef.current) {
          void dispatchEmergencyCommand("rtl");
        } else {
          void dispatchEmergencyCommand("land");
        }
      }
    }, 1000);

    return () => clearInterval(timer);
  }, []);

  return null;
}
