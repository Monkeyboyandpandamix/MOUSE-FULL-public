import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Progress } from "@/components/ui/progress";
import { Separator } from "@/components/ui/separator";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ArrowUp, Navigation, Gauge, Thermometer, Zap, Activity, AlertTriangle } from "lucide-react";
import { AttitudeIndicator } from "./AttitudeIndicator";
import { GyroscopeIndicator } from "./GyroscopeIndicator";
import { useState, useEffect, useRef } from "react";
import { useTelemetry } from "@/contexts/TelemetryContext";
import { Badge } from "@/components/ui/badge";
import { useBME688Read } from "@/hooks/useBME688";
import { inferCellCount, lipoPercentFromPack } from "@/lib/battery";
import { MotorAlertBanner } from "./MotorAlertBanner";

interface MotorData {
  /** ArduPilot motor number when the flight controller reported it. */
  motor?: number;
  /** Output PWM, when streamed from the flight controller. */
  pwm?: number | null;
  rpm: number;
  temp: number;
  current: number;
  status: 'ok' | 'warning' | 'error';
}

interface SensorHealth {
  lidarRange: number | null;
  cpuTemp: number | null;
  escTemp: number | null;
  vibration: number | null;
  barometer: number | null;
  imuStatus: string;
  compassStatus: string;
}

interface StabilizerStatus {
  armed: boolean;
  payloadShiftEstimate: number;
  disturbanceCompensation: number;
  holdAltitude: number;
  altitudeError: number;
  adaptiveScale: number;
}

interface AutomationScriptRun {
  id?: string;
  name?: string;
  trigger?: string;
  reason?: string;
}

const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v));

/** Shown instead of a value the vehicle has not reported (never a placeholder number). */
const UNKNOWN = "—";

const COMPASS_POINTS = [
  "N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE",
  "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW",
] as const;

/** 16-point compass label for a heading in degrees; "—" when the heading is unknown. */
export function compassPoint(heading: number | null | undefined): string {
  if (typeof heading !== "number" || !Number.isFinite(heading)) return UNKNOWN;
  const deg = ((heading % 360) + 360) % 360;
  return COMPASS_POINTS[Math.round(deg / 22.5) % 16];
}

/**
 * The vehicle's home (HOME_POSITION) when a telemetry row carries one, as
 * `home: { lat, lng }` (the shape the mission download reports) or flat
 * `homeLatitude` / `homeLongitude`. The server telemetry stream
 * (scripts/mavlink_telemetry_stream.py) does not send it today, so the panel
 * shows "—" for the distance to home rather than guessing a home point.
 */
export function readHomePosition(data: Record<string, unknown> | null | undefined): { lat: number; lng: number } | null {
  if (!data || typeof data !== "object") return null;
  const nested = data.home && typeof data.home === "object" ? (data.home as { lat?: unknown; lng?: unknown }) : null;
  const lat = nested ? nested.lat : data.homeLatitude;
  const lng = nested ? nested.lng : data.homeLongitude;
  if (typeof lat !== "number" || typeof lng !== "number" || !Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  // 0,0 is what an unset HOME_POSITION (or Number(null)) looks like, not a real home.
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180 || (lat === 0 && lng === 0)) return null;
  return { lat, lng };
}

/** Great-circle distance in metres. */
function distanceMeters(lat1: number, lng1: number, lat2: number, lng2: number) {
  const R = 6371000; // Earth's radius in meters
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLng = (lng2 - lng1) * Math.PI / 180;
  const a = Math.sin(dLat/2) * Math.sin(dLat/2) +
            Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
            Math.sin(dLng/2) * Math.sin(dLng/2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
  return R * c;
}

const droneIdOf = (v: unknown): string | null => (v == null || v === "" ? null : String(v));

export function TelemetryPanel() {
  const [motorCount, setMotorCount] = useState(() => {
    const saved = localStorage.getItem('mouse_motor_count');
    return saved ? parseInt(saved) : 4;
  });

  const [motors, setMotors] = useState<MotorData[]>([]);
  // What the flight controller reports (FRAME_CLASS / SERVOn_FUNCTION via the
  // server's telemetry stream). It wins over the manual setting above, which
  // only applies when no vehicle has reported a frame.
  const [fcFrame, setFcFrame] = useState<{ motorCount: number; label: string } | null>(null);
  const effectiveMotorCount = fcFrame?.motorCount ?? motorCount;

  const [attitude, setAttitude] = useState({ pitch: 0, roll: 0, yaw: 0 });
  // null until the vehicle reports a heading.
  const [heading, setHeading] = useState<number | null>(null);
  const [sensorHealth, setSensorHealth] = useState<SensorHealth>({
    lidarRange: null,
    cpuTemp: null,
    escTemp: null,
    vibration: null,
    barometer: null,
    imuStatus: "NO DATA",
    compassStatus: "NO DATA",
  });
  const [stabilizerStatus, setStabilizerStatus] = useState<StabilizerStatus | null>(null);
  const [lastAutomationRun, setLastAutomationRun] = useState<{
    name: string;
    reason: string;
    trigger: string;
    at: number;
  } | null>(null);

  const { data: bme688Data } = useBME688Read({ refetchInterval: 3000 });
  const rawTelemetry = useTelemetry();

  // Flight state
  const [altitude, setAltitude] = useState(0);
  const [groundSpeed, setGroundSpeed] = useState(0);
  const [batteryPercent, setBatteryPercent] = useState(100);
  const [batteryVoltage, setBatteryVoltage] = useState(16.8);
  const [batteryCurrent, setBatteryCurrent] = useState(0);
  const [gpsStatus, setGpsStatus] = useState<"no_fix" | "2d_fix" | "3d_fix">("no_fix");
  const [gpsSatellites, setGpsSatellites] = useState(0);
  const [flightMode, setFlightMode] = useState<'idle' | 'takeoff' | 'flying' | 'landing' | 'rtl'>('idle');
  // Start point for the opt-in local simulator only (Burlington, NC, or the
  // browser's location below). It is never shown as the drone's position.
  const [position, setPosition] = useState({ lat: 36.0957, lng: -79.4378 });
  // UX-2: the default/browser location is not the drone's. Until telemetry reports a
  // position (or battery), the panel shows "--" instead of placeholder numbers.
  const [positionReported, setPositionReported] = useState(false);
  const [batteryReported, setBatteryReported] = useState(false);
  const [batteryVoltageReported, setBatteryVoltageReported] = useState(false);
  // Which drone the latest telemetry row came from (null when the row names none).
  // Home and mission progress are only shown for that drone.
  const [telemetryDroneId, setTelemetryDroneId] = useState<string | null>(null);
  // The vehicle's reported home, never a local guess (see readHomePosition).
  const [home, setHome] = useState<{ lat: number; lng: number; droneId: string | null } | null>(null);
  // Current mission item as the flight controller reports it (server mission-progress poll).
  const [missionProgress, setMissionProgress] = useState<{ droneId: string; index: number; count: number | null } | null>(null);

  // Seed the local simulator with the browser's location (not shown as the drone's).
  useEffect(() => {
    if (navigator.geolocation) {
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          setPosition({ lat: pos.coords.latitude, lng: pos.coords.longitude });
        },
        () => console.log("Using default telemetry location")
      );
    }
  }, []);

  useEffect(() => {
    const handleStabilizerStatus = (e: CustomEvent<StabilizerStatus>) => {
      const d = e.detail;
      if (!d) return;
      setStabilizerStatus({
        armed: Boolean(d.armed),
        payloadShiftEstimate: Number(d.payloadShiftEstimate) || 0,
        disturbanceCompensation: Number(d.disturbanceCompensation) || 0,
        holdAltitude: Number(d.holdAltitude) || 0,
        altitudeError: Number(d.altitudeError) || 0,
        adaptiveScale: Number(d.adaptiveScale) || 1,
      });
    };
    const handleAutomationRun = (e: CustomEvent<AutomationScriptRun>) => {
      const d = e.detail || {};
      setLastAutomationRun({
        name: d.name || "Unnamed script",
        reason: d.reason || "Manual run",
        trigger: d.trigger || "manual",
        at: Date.now(),
      });
    };
    window.addEventListener("stabilizer-status" as any, handleStabilizerStatus);
    window.addEventListener("automation-script-run" as any, handleAutomationRun);
    return () => {
      window.removeEventListener("stabilizer-status" as any, handleStabilizerStatus);
      window.removeEventListener("automation-script-run" as any, handleAutomationRun);
    };
  }, []);
  const lastExternalTelemetryTsRef = useRef(0);
  const batteryPercentRef = useRef(100);
  const batteryCellsRef = useRef<number | null>(null);
  const [guidedTarget, setGuidedTarget] = useState<{ lat: number; lng: number } | null>(null);
  const [externalTelemetryLive, setExternalTelemetryLive] = useState(false);
  const externalTelemetryStaleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [allowLocalTelemetryFallback] = useState(() => {
    try {
      return localStorage.getItem("mouse_enable_telemetry_sim") === "1";
    } catch {
      return false;
    }
  });
  
  useEffect(() => {
    batteryPercentRef.current = batteryPercent;
  }, [batteryPercent]);

  // Track drone arm state - sourced from telemetry/backend, not localStorage
  const [isArmed, setIsArmed] = useState(false);

  useEffect(() => {
    const handleMotorCountChange = (e: CustomEvent) => {
      setMotorCount(e.detail);
    };
    const handleArmStateChange = (e: CustomEvent<{ armed: boolean }>) => {
      setIsArmed(e.detail.armed);
      if (!e.detail.armed) {
        // Reset flight state when disarmed
        setFlightMode('idle');
        setAltitude(0);
        setGroundSpeed(0);
        setBatteryCurrent(0);
      }
    };
    // Drives the opt-in local simulator only. Home is never set from here: the
    // vehicle's home is where it armed (or a later DO_SET_HOME), which only the
    // vehicle can report.
    const handleCommandAck = (e: CustomEvent<{ commandType?: string; command?: { type?: string; payload?: any } }>) => {
      const commandType = String(e.detail?.commandType || e.detail?.command?.type || "").trim().toLowerCase();
      switch (commandType) {
        case "arm":
          setFlightMode("takeoff");
          break;
        case "land":
        case "abort": // abort switches to a recovery mode (LAND by default), it does not cut motors
          setFlightMode("landing");
          break;
        case "rtl":
          setFlightMode("rtl");
          break;
        case "disarm":
          setFlightMode("idle");
          setAltitude(0);
          setGroundSpeed(0);
          setGuidedTarget(null);
          break;
      }
    };
    const handleNavGuidance = (e: CustomEvent<{ command?: string; target?: any }>) => {
      if (e.detail?.command === "guided-waypoint" && typeof e.detail.target?.lat === "number" && typeof e.detail.target?.lng === "number") {
        setGuidedTarget({ lat: e.detail.target.lat, lng: e.detail.target.lng });
        setFlightMode("rtl");
      }
    };
    const handleSensorUpdate = (e: CustomEvent<any>) => {
      const d = e.detail || {};
      setSensorHealth((prev) => ({
        ...prev,
        lidarRange: typeof d.lidarRange === "number" ? d.lidarRange : prev.lidarRange,
        cpuTemp: typeof d.cpuTemp === "number" ? d.cpuTemp : prev.cpuTemp,
        escTemp: typeof d.escTemp === "number" ? d.escTemp : prev.escTemp,
        vibration: typeof d.vibration === "number" ? d.vibration : prev.vibration,
        barometer: typeof d.barometer === "number" ? d.barometer : prev.barometer,
        imuStatus: typeof d.imuStatus === "string" ? d.imuStatus : prev.imuStatus,
        compassStatus: typeof d.compassStatus === "string" ? d.compassStatus : prev.compassStatus,
      }));
    };
    const frameFromDetail = (d: any) => {
      const n = Number(d?.motorCount);
      if (!Number.isInteger(n) || n < 1 || n > 32) return;
      const f = d?.frame ?? d;
      const label = [f?.frameClassName, f?.frameTypeName].filter((x: unknown) => typeof x === "string" && x).join(" ");
      setFcFrame({ motorCount: n, label });
    };
    const handleAirframe = (e: CustomEvent<any>) => frameFromDetail(e.detail);
    // Server `mission_updated` (relayed by TopBar): while a mission run is active
    // the server reads the mission back from the flight controller and reports
    // the item it marks current. Only used when the event names the drone, so
    // another drone's mission is never shown as this one's.
    const handleMissionUpdated = (e: CustomEvent<any>) => {
      const d = e.detail || {};
      const droneId = droneIdOf(d.droneId);
      if (!droneId) return;
      const index = d.currentWaypointIndex;
      if (d.status !== "running" || !Number.isInteger(index) || index < 0) {
        setMissionProgress((prev) => (prev?.droneId === droneId ? null : prev));
        return;
      }
      const count = Number.isInteger(d.waypointCount) && d.waypointCount > index ? d.waypointCount : null;
      setMissionProgress({ droneId, index, count });
    };
    const handleMotorTelemetry = (e: CustomEvent<any>) => {
      const list = Array.isArray(e.detail?.motors) ? e.detail.motors : Array.isArray(e.detail) ? e.detail : null;
      if (!list) return;
      if (e.detail?.source === "server_stream") frameFromDetail(e.detail);
      setMotors((prev) =>
        list.map((m: any, idx: number) => ({
          motor: Number.isInteger(m?.motor) ? m.motor : undefined,
          pwm: Number.isFinite(m?.pwm) ? m.pwm : null,
          rpm: Number.isFinite(m?.rpm) ? m.rpm : prev[idx]?.rpm ?? 0,
          temp: Number.isFinite(m?.temp) ? m.temp : prev[idx]?.temp ?? 0,
          current: Number.isFinite(m?.current) ? m.current : prev[idx]?.current ?? 0,
          status: m?.status === "warning" || m?.status === "error" ? m.status : "ok",
        })),
      );
    };
    window.addEventListener('motor-count-changed' as any, handleMotorCountChange);
    window.addEventListener('arm-state-changed' as any, handleArmStateChange);
    window.addEventListener('command-acked' as any, handleCommandAck);
    window.addEventListener('ml-nav-guidance' as any, handleNavGuidance);
    window.addEventListener('sensor-update' as any, handleSensorUpdate);
    window.addEventListener('motor-telemetry-update' as any, handleMotorTelemetry);
    window.addEventListener('airframe-detected' as any, handleAirframe);
    window.addEventListener('mission-updated' as any, handleMissionUpdated);
    return () => {
      window.removeEventListener('mission-updated' as any, handleMissionUpdated);
      window.removeEventListener('airframe-detected' as any, handleAirframe);
      window.removeEventListener('motor-count-changed' as any, handleMotorCountChange);
      window.removeEventListener('arm-state-changed' as any, handleArmStateChange);
      window.removeEventListener('command-acked' as any, handleCommandAck);
      window.removeEventListener('ml-nav-guidance' as any, handleNavGuidance);
      window.removeEventListener('sensor-update' as any, handleSensorUpdate);
      window.removeEventListener('motor-telemetry-update' as any, handleMotorTelemetry);
    };
  }, []);

  // Initialize motors based on motor count - all start at zero until real data arrives
  useEffect(() => {
    const newMotors: MotorData[] = [];
    for (let i = 0; i < effectiveMotorCount; i++) {
      newMotors.push({
        rpm: 0,
        temp: 0,
        current: 0,
        status: 'ok'
      });
    }
    setMotors(newMotors);
  }, [effectiveMotorCount]);

  // Listen for real telemetry data from WebSocket/MAVLink via TelemetryProvider
  useEffect(() => {
    const data = rawTelemetry as Record<string, unknown> | null | undefined;
    if (!data || typeof data !== "object") return;
    (window as any).__currentTelemetry = { ...(window as any).__currentTelemetry, ...data };
    if (data.source !== "sim") {
      lastExternalTelemetryTsRef.current = Date.now();
      setExternalTelemetryLive(true);
      if (externalTelemetryStaleTimerRef.current) {
        clearTimeout(externalTelemetryStaleTimerRef.current);
      }
      externalTelemetryStaleTimerRef.current = setTimeout(() => {
        setExternalTelemetryLive(false);
        externalTelemetryStaleTimerRef.current = null;
      }, 3000);
    }
    const rowDroneId = droneIdOf(data.droneId);
    setTelemetryDroneId(rowDroneId);
    const reportedHome = readHomePosition(data);
    if (reportedHome) setHome({ ...reportedHome, droneId: rowDroneId });
    if (data.attitude) setAttitude(data.attitude as { pitch: number; roll: number; yaw: number });
    if (typeof data.heading === "number" && Number.isFinite(data.heading)) setHeading(data.heading);
    if (data.altitude !== undefined) setAltitude(data.altitude as number);
    if (data.groundSpeed !== undefined) setGroundSpeed(data.groundSpeed as number);
    if (data.position) {
      const p = data.position as { lat?: unknown; lng?: unknown };
      if (typeof p.lat === "number" && typeof p.lng === "number" && Number.isFinite(p.lat) && Number.isFinite(p.lng)) {
        setPosition({ lat: p.lat, lng: p.lng });
        setPositionReported(true);
      }
    }
    if (data.motors) setMotors(data.motors as MotorData[]);
    // MATH-B2: prefer the flight controller's percentage; otherwise estimate per
    // cell on a LiPo curve. Cell count: telemetry > configured > inferred once.
    if (typeof data.batteryCells === "number" && Number.isInteger(data.batteryCells)) {
      batteryCellsRef.current = data.batteryCells;
    }
    if (typeof data.batteryPercent === "number" && data.batteryPercent >= 0) {
      setBatteryPercent(clamp(data.batteryPercent, 0, 100));
      setBatteryReported(true);
    } else if (typeof data.batteryVoltage === "number" && data.batteryVoltage > 0) {
      if (batteryCellsRef.current == null) {
        const configured = Number(localStorage.getItem("mouse_battery_cells"));
        batteryCellsRef.current = Number.isInteger(configured) && configured > 0 ? configured : inferCellCount(data.batteryVoltage);
      }
      const inferred = lipoPercentFromPack(data.batteryVoltage, batteryCellsRef.current);
      if (inferred != null && Number.isFinite(inferred)) {
        setBatteryPercent(clamp(inferred, 0, 100));
        setBatteryReported(true);
      }
    }
    // Only show a voltage that was actually reported (it used to be fabricated from the percentage).
    if (typeof data.batteryVoltage === "number") {
      setBatteryVoltage(data.batteryVoltage);
      setBatteryVoltageReported(true);
    }
    if (typeof data.batteryCurrent === "number") setBatteryCurrent(Math.max(0, data.batteryCurrent));
    if (typeof data.gpsSatellites === "number") setGpsSatellites(Math.max(0, Math.round(data.gpsSatellites)));
    if (typeof data.armed === "boolean") setIsArmed(data.armed);
    if (data.gpsStatus === "3d_fix" || data.gpsStatus === "2d_fix" || data.gpsStatus === "no_fix") {
      setGpsStatus(data.gpsStatus as "no_fix" | "2d_fix" | "3d_fix");
    } else if (data.gpsFixType === 3) {
      setGpsStatus("3d_fix");
    } else if (data.gpsFixType === 2) {
      setGpsStatus("2d_fix");
    } else if (data.gpsFixType === 0 || data.gpsFixType === "no_fix") {
      setGpsStatus("no_fix");
    }
    setSensorHealth((prev) => {
      const motors = data.motors as MotorData[] | undefined;
      const escTempFromMotors = motors?.length
        ? Math.max(...motors.map((m) => m.temp ?? 0))
        : prev.escTemp;
      const vibrationMagnitude =
        typeof data.vibrationX === "number" &&
        typeof data.vibrationY === "number" &&
        typeof data.vibrationZ === "number"
          ? Math.sqrt(
              (data.vibrationX as number) ** 2 +
                (data.vibrationY as number) ** 2 +
                (data.vibrationZ as number) ** 2,
            )
          : prev.vibration;
      return {
        lidarRange: typeof data.lidarRange === "number" ? data.lidarRange : prev.lidarRange,
        cpuTemp: typeof data.cpuTemp === "number" ? data.cpuTemp : prev.cpuTemp,
        escTemp: typeof escTempFromMotors === "number" ? escTempFromMotors : prev.escTemp,
        vibration: typeof vibrationMagnitude === "number" ? vibrationMagnitude : prev.vibration,
        barometer: typeof data.pressure === "number" ? data.pressure : prev.barometer,
        imuStatus: data.attitude ? "OK" : prev.imuStatus,
        compassStatus: typeof data.heading === "number" ? "OK" : prev.compassStatus,
      };
    });
  }, [rawTelemetry]);

  useEffect(() => {
    if (!bme688Data) return;
    setSensorHealth((prev) => ({
      ...prev,
      barometer: typeof bme688Data.pressure === "number" ? bme688Data.pressure : prev.barometer,
      cpuTemp:
        typeof bme688Data.temperature_c === "number"
          ? Math.max(prev.cpuTemp ?? 0, bme688Data.temperature_c)
          : prev.cpuTemp,
    }));
  }, [bme688Data?.pressure, bme688Data?.temperature_c]);

  useEffect(() => {
    return () => {
      if (externalTelemetryStaleTimerRef.current) {
        clearTimeout(externalTelemetryStaleTimerRef.current);
        externalTelemetryStaleTimerRef.current = null;
      }
    };
  }, []);

  // Local fallback telemetry simulation when no external stream is available.
  useEffect(() => {
    if (!allowLocalTelemetryFallback) return;
    const interval = setInterval(() => {
      if (isArmed) return;
      if (Date.now() - lastExternalTelemetryTsRef.current < 2000) return;

      const altitudeStep = flightMode === 'takeoff' ? 1.2 : flightMode === 'landing' ? -1.1 : 0;
      const nextAltitude = Math.max(0, altitude + altitudeStep);
      const nextSpeed = flightMode === 'takeoff' || flightMode === 'flying' || flightMode === 'rtl' ? Math.max(2, groundSpeed) : Math.max(0, groundSpeed - 0.5);
      const currentDrawA = flightMode === "idle" ? 0.4 : flightMode === "flying" ? 14 : flightMode === "rtl" ? 16 : 11;
      const drainPctPerTick = currentDrawA / 65 / 4; // ~65A equivalent pack draw over 1s at 250ms tick
      const nextBatteryPercent = clamp(batteryPercent - drainPctPerTick, 0, 100);
      const nextBatteryVoltage = 13.2 + (nextBatteryPercent / 100) * (16.8 - 13.2);
      const yawDelta = flightMode === 'rtl' ? 1.5 : 0.2;
      const nextYaw = attitude.yaw + yawDelta;
      const nextHeading = (((heading ?? 0) + yawDelta) % 360 + 360) % 360;

      if (flightMode === 'takeoff' && nextAltitude > 8) {
        setFlightMode('flying');
      }
      if (flightMode === 'landing' && nextAltitude <= 0.1) {
        setFlightMode('idle');
      }

      const movementScale = nextSpeed * 0.00001;
      const rad = (nextHeading * Math.PI) / 180;
      let nextPosition = {
        lat: position.lat + Math.cos(rad) * movementScale,
        lng: position.lng + Math.sin(rad) * movementScale,
      };

      if (guidedTarget) {
        const dLat = guidedTarget.lat - position.lat;
        const dLng = guidedTarget.lng - position.lng;
        const dist = Math.sqrt(dLat * dLat + dLng * dLng);
        if (dist < 0.00001) {
          setGuidedTarget(null);
          window.dispatchEvent(
            new CustomEvent("waypoint-reached", {
              detail: { lat: guidedTarget.lat, lng: guidedTarget.lng },
            }),
          );
        } else {
          const step = Math.min(0.15, movementScale / Math.max(dist, 0.0000001));
          nextPosition = {
            lat: position.lat + dLat * step,
            lng: position.lng + dLng * step,
          };
        }
      }

      setBatteryPercent(nextBatteryPercent);
      setBatteryVoltage(nextBatteryVoltage);
      setBatteryCurrent(currentDrawA);
      setGpsSatellites((prev) => (flightMode === "idle" ? Math.max(0, prev - 1) : Math.min(16, Math.max(8, prev + 1))));
      setGpsStatus(flightMode === "idle" ? "no_fix" : "3d_fix");

      window.dispatchEvent(
        new CustomEvent('telemetry-update', {
          detail: {
            source: 'sim',
            attitude: {
              pitch: flightMode === 'takeoff' ? Math.max(0, 10 - nextAltitude) : attitude.pitch * 0.95,
              roll: attitude.roll * 0.95,
              yaw: nextYaw,
            },
            heading: nextHeading,
            altitude: nextAltitude,
            groundSpeed: nextSpeed,
            position: nextPosition,
            batteryPercent: nextBatteryPercent,
            batteryVoltage: nextBatteryVoltage,
            batteryCurrent: currentDrawA,
            gpsStatus: flightMode === "idle" ? "no_fix" : "3d_fix",
            gpsSatellites: flightMode === "idle" ? 0 : Math.min(16, Math.max(8, gpsSatellites)),
            motors: motors.length
              ? motors.map((m) => ({
                  ...m,
                  rpm: flightMode === 'idle' ? 0 : Math.max(1200, m.rpm || 1800),
                  temp: Math.min(75, (m.temp || 25) + 0.2),
                  current: flightMode === 'idle' ? 0 : Math.max(4, m.current || 6),
                  status: 'ok' as const,
                }))
              : undefined,
          },
        }),
      );
      (window as any).__currentTelemetry = {
        ...(window as any).__currentTelemetry,
        source: 'sim',
        attitude: {
          pitch: flightMode === 'takeoff' ? Math.max(0, 10 - nextAltitude) : attitude.pitch * 0.95,
          roll: attitude.roll * 0.95,
          yaw: nextYaw,
        },
        heading: nextHeading,
        altitude: nextAltitude,
        groundSpeed: nextSpeed,
        position: nextPosition,
        batteryPercent: nextBatteryPercent,
        batteryVoltage: nextBatteryVoltage,
        batteryCurrent: currentDrawA,
        gpsStatus: flightMode === "idle" ? "no_fix" : "3d_fix",
        gpsSatellites: flightMode === "idle" ? 0 : Math.min(16, Math.max(8, gpsSatellites)),
      };
    }, 250);

    return () => clearInterval(interval);
  }, [allowLocalTelemetryFallback, isArmed, flightMode, altitude, groundSpeed, heading, attitude, position, motors, guidedTarget, batteryPercent, gpsSatellites]);

  const [isCollapsed, setIsCollapsed] = useState(false);

  // Navigation rows: a value only when the vehicle reported what it needs.
  const headingDeg = heading == null ? null : ((Math.round(heading) % 360) + 360) % 360;
  const homeForDrone = home && home.droneId === telemetryDroneId ? home : null;
  const distToHome =
    homeForDrone && positionReported
      ? distanceMeters(position.lat, position.lng, homeForDrone.lat, homeForDrone.lng)
      : null;
  const distToHomeWhyUnknown = !homeForDrone
    ? "Home position not reported by the vehicle"
    : "Vehicle position not reported";
  const missionForDrone =
    missionProgress && telemetryDroneId != null && missionProgress.droneId === telemetryDroneId ? missionProgress : null;

  if (isCollapsed) {
    return (
      <div className="w-10 h-full border-l border-border bg-card/80 backdrop-blur-md flex flex-col items-center py-4">
        <button 
          onClick={() => setIsCollapsed(false)}
          className="p-2 rounded-lg hover:bg-accent text-muted-foreground hover:text-foreground"
          title="Expand Telemetry"
        >
          <Gauge className="h-5 w-5" />
        </button>
        <div className="flex-1 flex flex-col items-center justify-center gap-2 text-[10px] text-muted-foreground">
          <div className="writing-mode-vertical transform -rotate-90 whitespace-nowrap">TELEMETRY</div>
        </div>
      </div>
    );
  }

  return (
    <Card role="complementary" aria-label="Telemetry" className="w-56 sm:w-64 lg:w-80 h-full border-l border-border rounded-none bg-card/80 backdrop-blur-md overflow-hidden flex flex-col">
      <CardHeader className="pb-2 shrink-0">
        <CardTitle className="text-xs sm:text-sm font-mono text-muted-foreground uppercase tracking-widest flex items-center justify-between gap-2">
          <span className="flex items-center gap-2">
            <Gauge className="h-4 w-4" /> Telemetry
            {isArmed ? (
              externalTelemetryLive ? (
                <Badge variant="default" className="bg-emerald-500/20 text-emerald-500 text-[8px] px-1.5 py-0 border-emerald-500/30">LIVE</Badge>
              ) : (
                <Badge variant="destructive" className="text-[8px] px-1.5 py-0">STALE</Badge>
              )
            ) : (
              <Badge variant="outline" className="text-muted-foreground text-[8px] px-1.5 py-0">OFFLINE</Badge>
            )}
            {(rawTelemetry as { source?: string } | null)?.source === "sim" && (
              <Badge variant="secondary" className="text-amber-600 bg-amber-500/20 text-[8px] px-1.5 py-0 border-amber-500/30">SIM</Badge>
            )}
          </span>
          <button 
            onClick={() => setIsCollapsed(true)}
            className="p-1 rounded hover:bg-accent text-muted-foreground hover:text-foreground"
            title="Collapse"
          >
            <ArrowUp className="h-3 w-3 rotate-90" />
          </button>
        </CardTitle>
      </CardHeader>
      <CardContent className="flex-1 overflow-hidden p-0">
        <MotorAlertBanner />
        <Tabs defaultValue="flight" className="h-full flex flex-col">
          <TabsList className="grid w-full grid-cols-3 mx-4">
            <TabsTrigger value="flight" className="text-xs">Flight</TabsTrigger>
            <TabsTrigger value="motors" className="text-xs">Motors</TabsTrigger>
            <TabsTrigger value="sensors" className="text-xs">Sensors</TabsTrigger>
          </TabsList>

          <TabsContent value="flight" className="flex-1 overflow-y-auto px-4 mt-2 space-y-4">
            {isArmed && !externalTelemetryLive && (
              <div className="rounded-md border border-destructive/50 bg-destructive/10 px-2 py-1 text-[10px] text-destructive">
                External telemetry link is stale. Local simulation is disabled while armed.
              </div>
            )}
            {/* Attitude & Gyro Indicators */}
            <div className="flex justify-center gap-4 py-2">
              <div className="text-center">
                <AttitudeIndicator pitch={attitude.pitch} roll={attitude.roll} size={100} />
                <p className="text-[10px] text-muted-foreground mt-6">ATTITUDE</p>
              </div>
              <div className="text-center">
                <GyroscopeIndicator yaw={attitude.yaw} heading={heading ?? 0} size={100} />
                <p className="text-[10px] text-muted-foreground mt-6">HEADING</p>
              </div>
            </div>

            <Separator />

            {/* Altitude & Speed */}
            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-1">
                <span className="text-xs text-muted-foreground uppercase">Altitude (AGL)</span>
                <div className="text-2xl font-mono font-bold text-primary flex items-baseline gap-1">
                  {altitude.toFixed(1)} <span className="text-sm text-muted-foreground">m</span>
                </div>
                <Progress aria-label="Altitude (scale 0-100 m)" value={Math.min((altitude / 100) * 100, 100)} className="h-1 bg-muted" />
              </div>
              <div className="space-y-1">
                <span className="text-xs text-muted-foreground uppercase">Ground Speed</span>
                <div className="text-2xl font-mono font-bold text-primary flex items-baseline gap-1">
                  {groundSpeed.toFixed(1)} <span className="text-sm text-muted-foreground">m/s</span>
                </div>
                <Progress aria-label="Ground speed (scale 0-20 m/s)" value={Math.min((groundSpeed / 20) * 100, 100)} className="h-1 bg-muted" />
              </div>
            </div>

            <Separator />

            <div className="space-y-1">
              <div className="flex items-center justify-between text-xs">
                <span className="text-muted-foreground uppercase">Battery</span>
                <span
                  data-testid="text-battery"
                  className={!batteryReported ? "font-mono text-muted-foreground" : batteryPercent <= 20 ? "font-mono text-red-500" : "font-mono text-emerald-500"}
                  aria-label={batteryReported ? undefined : "Battery not reported"}
                >
                  {batteryReported ? `${batteryPercent.toFixed(0)}%` : "--"}
                  {batteryVoltageReported ? ` (${batteryVoltage.toFixed(1)}V)` : ""}
                </span>
              </div>
              <Progress aria-label="Battery" value={batteryReported ? batteryPercent : 0} className="h-1 bg-muted" />
            </div>

            <Separator />

            {/* Attitude Values */}
            <div className="grid grid-cols-3 gap-2 text-center">
              <div className="p-2 bg-muted/20 rounded border border-border/50">
                <div className="text-xs text-muted-foreground">PITCH</div>
                <div className="font-mono text-lg text-foreground">{attitude.pitch.toFixed(1)}°</div>
              </div>
              <div className="p-2 bg-muted/20 rounded border border-border/50">
                <div className="text-xs text-muted-foreground">ROLL</div>
                <div className="font-mono text-lg text-foreground">{attitude.roll.toFixed(1)}°</div>
              </div>
              <div className="p-2 bg-muted/20 rounded border border-border/50">
                <div className="text-xs text-muted-foreground">YAW</div>
                <div className="font-mono text-lg text-foreground">{attitude.yaw.toFixed(0)}°</div>
              </div>
            </div>

            <Separator />

            {/* GPS & Navigation */}
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-xs text-muted-foreground uppercase flex items-center gap-1">
                  <Navigation className="h-3 w-3" /> Heading
                </span>
                <span
                  data-testid="text-heading"
                  className={headingDeg == null ? "font-mono text-muted-foreground" : "font-mono text-primary"}
                  title={headingDeg == null ? "Heading not reported by the vehicle" : undefined}
                >
                  {headingDeg == null ? UNKNOWN : `${compassPoint(headingDeg)} ${headingDeg}°`}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-xs text-muted-foreground uppercase">Dist. to Home</span>
                <span
                  data-testid="text-dist-home"
                  className={distToHome == null ? "font-mono text-muted-foreground" : "font-mono text-foreground"}
                  title={distToHome == null ? distToHomeWhyUnknown : "Distance from the home position the vehicle reported"}
                >
                  {distToHome == null ? UNKNOWN : `${Math.round(distToHome)}m`}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-xs text-muted-foreground uppercase">Next Waypoint</span>
                <span
                  data-testid="text-next-waypoint"
                  className={missionForDrone ? "font-mono text-foreground" : "font-mono text-muted-foreground"}
                  title={
                    missionForDrone
                      ? "Mission item the flight controller reports as current"
                      : "Current mission item not reported for this vehicle"
                  }
                >
                  {missionForDrone
                    ? `#${missionForDrone.index + 1}${missionForDrone.count != null ? ` of ${missionForDrone.count}` : ""}`
                    : UNKNOWN}
                </span>
              </div>
            </div>

            <Separator />

            <div className="space-y-3">
              <span className="text-xs text-muted-foreground uppercase font-bold">Autonomy</span>
              <div className="flex items-center justify-between text-xs">
                <span className="text-muted-foreground">Stabilizer</span>
                <span className={stabilizerStatus?.armed ? "font-mono text-emerald-500" : "font-mono text-muted-foreground"}>
                  {stabilizerStatus?.armed ? "ACTIVE" : "STANDBY"}
                </span>
              </div>
              <div className="flex items-center justify-between text-xs">
                <span className="text-muted-foreground">Payload Shift</span>
                <span className="font-mono text-foreground">
                  {stabilizerStatus ? stabilizerStatus.payloadShiftEstimate.toFixed(2) : "---"}
                </span>
              </div>
              <div className="flex items-center justify-between text-xs">
                <span className="text-muted-foreground">Disturbance Comp.</span>
                <span className="font-mono text-foreground">
                  {stabilizerStatus ? stabilizerStatus.disturbanceCompensation.toFixed(2) : "---"}
                </span>
              </div>
              <div className="flex items-center justify-between text-xs">
                <span className="text-muted-foreground">Last Script</span>
                <span className="font-mono text-muted-foreground">
                  {lastAutomationRun
                    ? `${lastAutomationRun.name.slice(0, 14)} (${lastAutomationRun.trigger})`
                    : "---"}
                </span>
              </div>
            </div>

            <Separator />

            {/* Position Data */}
            <div className="space-y-2">
              <span className="text-xs text-muted-foreground uppercase font-bold">Position</span>
              <div className="space-y-1 font-mono text-xs">
                <div className="flex justify-between">
                  <span className="text-muted-foreground">Lat:</span>
                  <span className="text-foreground" data-testid="text-position-lat">{positionReported ? `${position.lat.toFixed(6)}°` : "--"}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-muted-foreground">Lon:</span>
                  <span className="text-foreground" data-testid="text-position-lng">{positionReported ? `${position.lng.toFixed(6)}°` : "--"}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-muted-foreground">GPS Fix:</span>
                  <span className={gpsStatus === "3d_fix" ? "text-emerald-500" : gpsStatus === "2d_fix" ? "text-amber-500" : "text-muted-foreground"}>
                    {gpsStatus.replace("_", " ").toUpperCase()}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-muted-foreground">Satellites:</span>
                  <span className="text-foreground">{gpsSatellites || 0}</span>
                </div>
              </div>
            </div>
          </TabsContent>

          <TabsContent value="motors" className="flex-1 overflow-y-auto px-4 mt-2 space-y-4">
            <div className="flex items-center justify-between mb-2">
              <Badge variant="outline" className="text-primary border-primary/30">
                {fcFrame
                  ? `${fcFrame.motorCount} Motors (flight controller${fcFrame.label ? `: ${fcFrame.label}` : ""})`
                  : `${motorCount} Motors Configured`}
              </Badge>
            </div>

            <div className="space-y-3">
              <span className="text-xs text-muted-foreground uppercase font-bold flex items-center gap-2">
                <Zap className="h-3 w-3" /> Motor RPM
              </span>
              
              {motors.map((motor, idx) => (
                <div key={idx} className="space-y-1" data-testid={`motor-rpm-${idx + 1}`}>
                  <div className="flex justify-between text-xs">
                    <span className="text-muted-foreground flex items-center gap-1">
                      Motor {motor.motor ?? idx + 1}
                      {typeof motor.pwm === "number" && <span className="font-mono text-[10px]">{motor.pwm}us</span>}
                      {motor.status === 'warning' && <AlertTriangle className="h-3 w-3 text-amber-500" />}
                      {motor.status === 'error' && <AlertTriangle className="h-3 w-3 text-red-500" />}
                    </span>
                    <span className="font-mono text-primary">{Math.round(motor.rpm)} RPM</span>
                  </div>
                  <div className="h-1.5 w-full bg-muted rounded-full overflow-hidden">
                    <div 
                      className="h-full bg-primary" 
                      style={{ width: `${Math.min((motor.rpm / 5000) * 100, 100)}%` }}
                    />
                  </div>
                </div>
              ))}
            </div>

            <Separator />

            <div className="space-y-3">
              <span className="text-xs text-muted-foreground uppercase font-bold flex items-center gap-2">
                <Thermometer className="h-3 w-3" /> Motor Temps
              </span>
              
              {motors.map((motor, idx) => (
                <div key={idx} className="space-y-1" data-testid={`motor-temp-${idx + 1}`}>
                  <div className="flex justify-between text-xs">
                    <span className="text-muted-foreground">Motor {idx + 1}</span>
                    <span className={`font-mono ${motor.temp > 60 ? 'text-red-500' : motor.temp > 50 ? 'text-amber-500' : 'text-amber-400'}`}>
                      {motor.temp.toFixed(1)}°C
                    </span>
                  </div>
                  <div className="h-1.5 w-full bg-muted rounded-full overflow-hidden">
                    <div 
                      className={`h-full ${motor.temp > 60 ? 'bg-red-500' : motor.temp > 50 ? 'bg-amber-500' : 'bg-amber-400'}`}
                      style={{ width: `${Math.min((motor.temp / 80) * 100, 100)}%` }}
                    />
                  </div>
                </div>
              ))}
            </div>

            <Separator />

            <div className="space-y-3">
              <span className="text-xs text-muted-foreground uppercase font-bold flex items-center gap-2">
                <Activity className="h-3 w-3" /> Current Draw
              </span>
              
              {motors.map((motor, idx) => (
                <div key={idx} className="space-y-1" data-testid={`motor-current-${idx + 1}`}>
                  <div className="flex justify-between text-xs">
                    <span className="text-muted-foreground">Motor {idx + 1}</span>
                    <span className="font-mono text-emerald-500">{motor.current.toFixed(1)}A</span>
                  </div>
                  <div className="h-1.5 w-full bg-muted rounded-full overflow-hidden">
                    <div 
                      className="h-full bg-emerald-500" 
                      style={{ width: `${Math.min((motor.current / 20) * 100, 100)}%` }}
                    />
                  </div>
                </div>
              ))}
            </div>
          </TabsContent>

          <TabsContent value="sensors" className="flex-1 overflow-y-auto px-4 mt-2 space-y-4">
            <div className="space-y-3">
              <span className="text-xs text-muted-foreground uppercase font-bold">System Health</span>
              <p className="text-xs text-muted-foreground italic">
                {(sensorHealth.cpuTemp || sensorHealth.lidarRange || sensorHealth.vibration)
                  ? "Live sensor telemetry"
                  : "Waiting for sensor data..."}
              </p>
              
              <div className="space-y-1">
                <div className="flex justify-between text-xs">
                  <span className="text-muted-foreground">LiDAR Range</span>
                  <span className="font-mono text-muted-foreground">
                    {sensorHealth.lidarRange != null ? `${sensorHealth.lidarRange.toFixed(1)}m` : "---"}
                  </span>
                </div>
                <div className="h-1.5 w-full bg-muted rounded-full overflow-hidden">
                  <div
                    className="h-full bg-primary"
                    style={{ width: `${sensorHealth.lidarRange != null ? Math.min(100, (sensorHealth.lidarRange / 50) * 100) : 0}%` }}
                  />
                </div>
              </div>

              <div className="space-y-1">
                <div className="flex justify-between text-xs">
                  <span className="text-muted-foreground flex items-center gap-1">
                    <Thermometer className="h-3 w-3" /> CPU Temp
                  </span>
                  <span className="font-mono text-muted-foreground">
                    {sensorHealth.cpuTemp != null ? `${sensorHealth.cpuTemp.toFixed(1)}°C` : "---"}
                  </span>
                </div>
                <div className="h-1.5 w-full bg-muted rounded-full overflow-hidden">
                  <div
                    className="h-full bg-amber-500"
                    style={{ width: `${sensorHealth.cpuTemp != null ? Math.min(100, (sensorHealth.cpuTemp / 90) * 100) : 0}%` }}
                  />
                </div>
              </div>

              <div className="space-y-1">
                <div className="flex justify-between text-xs">
                  <span className="text-muted-foreground flex items-center gap-1">
                    <Thermometer className="h-3 w-3" /> ESC Temp
                  </span>
                  <span className="font-mono text-muted-foreground">
                    {sensorHealth.escTemp != null ? `${sensorHealth.escTemp.toFixed(1)}°C` : "---"}
                  </span>
                </div>
                <div className="h-1.5 w-full bg-muted rounded-full overflow-hidden">
                  <div
                    className="h-full bg-amber-400"
                    style={{ width: `${sensorHealth.escTemp != null ? Math.min(100, (sensorHealth.escTemp / 90) * 100) : 0}%` }}
                  />
                </div>
              </div>
              
              <div className="space-y-1">
                <div className="flex justify-between text-xs">
                  <span className="text-muted-foreground">Vibration</span>
                  <span className="font-mono text-muted-foreground">
                    {sensorHealth.vibration != null ? sensorHealth.vibration.toFixed(2) : "---"}
                  </span>
                </div>
                <div className="h-1.5 w-full bg-muted rounded-full overflow-hidden">
                  <div
                    className="h-full bg-destructive"
                    style={{ width: `${sensorHealth.vibration != null ? Math.min(100, sensorHealth.vibration * 100) : 0}%` }}
                  />
                </div>
              </div>
            </div>

            <Separator />

            <div className="space-y-3">
              <span className="text-xs text-muted-foreground uppercase font-bold">Additional Sensors</span>
              
              <div className="space-y-2 text-xs">
                <div className="flex justify-between p-2 bg-muted/20 rounded">
                  <span className="text-muted-foreground">Barometer</span>
                  <span className="font-mono text-muted-foreground">
                    {sensorHealth.barometer != null ? `${sensorHealth.barometer.toFixed(1)} hPa` : "---"}
                  </span>
                </div>
                <div className="flex justify-between p-2 bg-muted/20 rounded">
                  <span className="text-muted-foreground">IMU Status</span>
                  <span className="font-mono text-muted-foreground">{sensorHealth.imuStatus}</span>
                </div>
                <div className="flex justify-between p-2 bg-muted/20 rounded">
                  <span className="text-muted-foreground">Compass</span>
                  <span className="font-mono text-muted-foreground">{sensorHealth.compassStatus}</span>
                </div>
              </div>
            </div>
          </TabsContent>
        </Tabs>
      </CardContent>
    </Card>
  );
}
