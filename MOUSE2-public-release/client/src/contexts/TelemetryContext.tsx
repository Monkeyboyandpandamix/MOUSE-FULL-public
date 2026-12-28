/**
 * Single subscription point for telemetry-update events.
 * Components use useTelemetry() instead of addEventListener to reduce duplicate listeners.
 */
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { readStoredSelectedDrone } from "@/lib/clientState";

export interface TelemetryData {
  position?: { lat: number; lng: number };
  latitude?: number;
  longitude?: number;
  heading?: number;
  yaw?: number;
  groundSpeed?: number;
  speed?: number;
  batteryPercent?: number;
  battery?: number;
  armed?: boolean;
  gpsStatus?: string;
  gpsFixType?: number;
  [key: string]: unknown;
}

const TelemetryContext = createContext<TelemetryData | null>(null);

function droneIdOf(drone: unknown): string | null {
  const id = (drone as { id?: unknown } | null)?.id;
  return id == null ? null : String(id);
}

export function TelemetryProvider({ children }: { children: ReactNode }) {
  const [telemetry, setTelemetry] = useState<TelemetryData | null>(null);

  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent<TelemetryData>).detail;
      if (detail && typeof detail === "object") {
        setTelemetry(detail);
        if (typeof detail.armed === "boolean") {
          window.dispatchEvent(new CustomEvent("arm-state-changed", { detail: { armed: detail.armed } }));
        }
      }
    };
    window.addEventListener("telemetry-update" as any, handler);
    return () => window.removeEventListener("telemetry-update" as any, handler);
  }, []);

  // A different drone was selected: drop the previous drone's last reading so
  // its altitude, speed and position are not shown as the new drone's. Only the
  // displayed reading is cleared; consumers that keep their own armed state
  // (ControlDeck, GamepadController) update only on a real armed flag.
  useEffect(() => {
    let selectedId = droneIdOf(readStoredSelectedDrone());
    const onDroneSelected = (e: Event) => {
      const nextId = droneIdOf((e as CustomEvent<unknown>).detail);
      if (nextId === selectedId) return; // same drone re-stored with fresh fields
      selectedId = nextId;
      setTelemetry(null);
    };
    window.addEventListener("drone-selected", onDroneSelected);
    return () => window.removeEventListener("drone-selected", onDroneSelected);
  }, []);

  return (
    <TelemetryContext.Provider value={telemetry}>
      {children}
    </TelemetryContext.Provider>
  );
}

export function useTelemetry(): TelemetryData | null {
  return useContext(TelemetryContext);
}
