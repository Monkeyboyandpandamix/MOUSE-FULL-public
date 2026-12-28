import { useEffect, useRef, useState } from "react";
import type { NoFlyZone } from "@/lib/noFlyZones";

const VEHICLE_POSITION_MAX_AGE_MS = 5 * 60_000;

function isUsablePosition(lat: number, lng: number): boolean {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    Math.abs(lat) <= 90 &&
    Math.abs(lng) <= 180 &&
    !(lat === 0 && lng === 0)
  );
}

function distanceMeters(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function useNoFlyZones() {
  const [localZones, setLocalZones] = useState<NoFlyZone[]>([]);
  const [liveZones, setLiveZones] = useState<NoFlyZone[]>([]);
  const [displayRangeMiles, setDisplayRangeMiles] = useState<number>(() => {
    const raw = Number(localStorage.getItem("mouse_airspace_display_range_miles") || 30);
    return Number.isFinite(raw) ? Math.max(1, Math.min(200, raw)) : 30;
  });

  useEffect(() => {
    const load = () => {
      const saved = localStorage.getItem("mouse_geofence_zones");
      if (!saved) {
        setLocalZones([]);
        return;
      }
      try {
        const parsed = JSON.parse(saved);
        setLocalZones(Array.isArray(parsed) ? parsed : []);
      } catch {
        setLocalZones([]);
      }
    };

    load();
    const onStorage = (e: StorageEvent) => {
      if (e.key === "mouse_geofence_zones") load();
    };

    window.addEventListener("storage", onStorage);
    window.addEventListener("geofence-updated", load as EventListener);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("geofence-updated", load as EventListener);
    };
  }, []);

  useEffect(() => {
    const syncRange = () => {
      const raw = Number(localStorage.getItem("mouse_airspace_display_range_miles") || 30);
      const next = Number.isFinite(raw) ? Math.max(1, Math.min(200, raw)) : 30;
      setDisplayRangeMiles(next);
    };
    const onStorage = (e: StorageEvent) => {
      if (e.key && e.key !== "mouse_airspace_display_range_miles") return;
      syncRange();
    };
    window.addEventListener("storage", onStorage);
    window.addEventListener("airspace-display-range-changed", syncRange as EventListener);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("airspace-display-range-changed", syncRange as EventListener);
    };
  }, []);

  // Live restricted airspace is looked up around the vehicle (the selected
  // drone's reported position), else around this browser's own location. With
  // neither known there is no live lookup: a made-up centre would show the
  // airspace of somewhere else as if it applied here.
  const vehicleRef = useRef<{ lat: number; lng: number; ts: number } | null>(null);
  const lastCentreRef = useRef<{ lat: number; lng: number } | null>(null);
  const updateRef = useRef<() => void>(() => {});

  useEffect(() => {
    const onTelemetry = (e: Event) => {
      const d = (e as CustomEvent<any>).detail || {};
      const lat = Number(d?.position?.lat ?? d?.latitude);
      const lng = Number(d?.position?.lng ?? d?.longitude);
      if (!isUsablePosition(lat, lng)) return;
      vehicleRef.current = { lat, lng, ts: Date.now() };
      const last = lastCentreRef.current;
      const radiusMeters = displayRangeMiles * 1609.344;
      // First vehicle fix, or the vehicle has moved a quarter of the range away.
      if (!last || distanceMeters(last, { lat, lng }) > radiusMeters / 4) updateRef.current();
    };
    window.addEventListener("telemetry-update", onTelemetry);
    return () => window.removeEventListener("telemetry-update", onTelemetry);
  }, [displayRangeMiles]);

  useEffect(() => {
    let active = true;

    const fetchLiveZones = async (lat: number, lng: number) => {
      lastCentreRef.current = { lat, lng };
      try {
        const radiusMeters = Math.round(displayRangeMiles * 1609.344);
        const res = await fetch(`/api/airspace/restricted?lat=${lat}&lng=${lng}&radiusMeters=${radiusMeters}`);
        if (!res.ok) {
          if (active) setLiveZones([]);
          return;
        }
        const data = await res.json();
        if (!active) return;
        if (data?.configured === false) {
          setLiveZones([]);
          return;
        }
        setLiveZones(Array.isArray(data?.zones) ? data.zones : []);
      } catch {
        if (active) setLiveZones([]);
      }
    };

    const noCentre = () => {
      lastCentreRef.current = null;
      if (active) setLiveZones([]);
    };

    const update = () => {
      if (!active) return;
      const vehicle = vehicleRef.current;
      if (vehicle && Date.now() - vehicle.ts < VEHICLE_POSITION_MAX_AGE_MS) {
        void fetchLiveZones(vehicle.lat, vehicle.lng);
        return;
      }
      if (!navigator.geolocation) {
        noCentre();
        return;
      }
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          if (isUsablePosition(pos.coords.latitude, pos.coords.longitude)) {
            void fetchLiveZones(pos.coords.latitude, pos.coords.longitude);
          } else {
            noCentre();
          }
        },
        noCentre,
        { enableHighAccuracy: false, timeout: 6000, maximumAge: 60000 },
      );
    };
    updateRef.current = update;

    update();
    const interval = setInterval(update, 180000);
    return () => {
      active = false;
      updateRef.current = () => {};
      clearInterval(interval);
    };
  }, [displayRangeMiles]);

  return [...localZones, ...liveZones].filter((zone) => zone?.enabled);
}
