import { useEffect, useRef } from "react";
import { toast } from "sonner";
import { BME688_THRESHOLDS } from "@shared/schema";
import { apiFetch } from "@/lib/api";

/**
 * Watches BME688 air-quality and IMU vibration telemetry and warns the
 * operator when a critical threshold trips. Mounts at the app root with no UI
 * of its own.
 *
 * It used to "engage ML stabilization", a browser law that was display only
 * (STAB-1) and was removed by owner decision on 2026-12-08: the flight
 * controller stabilizes the vehicle and the wind-envelope supervisor handles
 * strong wind. A warning tells the operator; nothing is sent to the vehicle.
 *
 * Cooldown: at most one warning per reason every 60 s.
 */
export function SensorAnomalyMonitor() {
  const lastWarnedRef = useRef<Map<string, number>>(new Map());

  useEffect(() => {
    const COOLDOWN_MS = 60_000;

    const warn = (kind: string, message: string) => {
      const now = Date.now();
      const last = lastWarnedRef.current.get(kind) ?? 0;
      if (now - last < COOLDOWN_MS) return;
      lastWarnedRef.current.set(kind, now);
      toast.warning(message, { duration: 6000 });
    };

    // Vibration over ~30 m/s² is ArduPilot's conventional "high" level; warn a little earlier.
    const VIB_THRESHOLD = 25;
    const onTelemetry = (e: Event) => {
      const d = (e as CustomEvent<any>).detail || {};
      const vx = Number(d.vibrationX ?? d.vibration_x ?? 0);
      const vy = Number(d.vibrationY ?? d.vibration_y ?? 0);
      const vz = Number(d.vibrationZ ?? d.vibration_z ?? 0);
      const peak = Math.max(Math.abs(vx), Math.abs(vy), Math.abs(vz));
      if (peak > VIB_THRESHOLD) {
        warn("vibration", `High IMU vibration: ${peak.toFixed(1)} m/s². Check props and mounts; position hold may degrade.`);
      }
    };
    window.addEventListener("telemetry-update", onTelemetry as any);

    let cancelled = false;
    const pollBme = async () => {
      try {
        const data = await apiFetch<any>("/api/bme688/read");
        const iaq = Number(data?.iaqScore ?? data?.iaq ?? data?.iaq_score ?? NaN);
        const co = Number(data?.coPpm ?? data?.co_ppm ?? NaN);
        const co2 = Number(data?.co2Ppm ?? data?.co2_ppm ?? NaN);

        if (Number.isFinite(co) && co >= BME688_THRESHOLDS.CO_CRITICAL) {
          warn("co", `CO ${co.toFixed(1)} ppm: critical`);
        } else if (Number.isFinite(iaq) && iaq >= BME688_THRESHOLDS.IAQ_POOR) {
          warn("iaq", `Air quality IAQ ${iaq.toFixed(0)}: poor`);
        } else if (Number.isFinite(co2) && co2 >= BME688_THRESHOLDS.CO2_HIGH) {
          warn("co2", `CO₂ ${co2.toFixed(0)} ppm: elevated`);
        }
      } catch {
        /* sensor offline; nothing to do */
      }
    };
    void pollBme();
    const bmeTimer = window.setInterval(() => {
      if (!cancelled) void pollBme();
    }, 7000);

    return () => {
      cancelled = true;
      window.removeEventListener("telemetry-update", onTelemetry as any);
      window.clearInterval(bmeTimer);
    };
  }, []);

  return null;
}
