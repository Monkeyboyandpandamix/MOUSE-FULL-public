import { detectAirframe, motorChannels, type DetectedAirframe } from "@shared/airframe";
import { MotorHealthMonitor, type EscReading, type MotorAlert, type MotorState } from "@shared/motorHealth";

/**
 * Turns the telemetry stream's motor rows (scripts/mavlink_telemetry_stream.py:
 * "frame", "motors", "statustext") into what the clients get:
 *
 * - `airframe`: what the flight controller says it is (shared/airframe.ts), once per stream start;
 * - `motor_telemetry`: per-motor output/RPM/status, at most MOTOR_TELEMETRY_HZ, plus on every alert change;
 * - `motor_alert`: when the motor-health alert appears, changes or clears.
 *
 * Alerts only: nothing here commands the vehicle (see shared/motorHealth.ts for why).
 */
export const MOTOR_TELEMETRY_HZ = 2;

export interface MotorFrameSummary {
  frameClass: number | null;
  frameClassName: string | null;
  frameTypeName: string | null;
  motorCount: number | null;
  motorCountSource: DetectedAirframe["motorCountSource"];
  motorLossTolerant: boolean;
  status: DetectedAirframe["status"];
  warnings: string[];
}

export interface MotorTelemetryPayload {
  source: "server_stream";
  armed: boolean;
  throttle: number | null;
  frame: MotorFrameSummary | null;
  motorCount: number | null;
  motors: MotorState[];
  alert: MotorAlert | null;
}

export type PipelineEvent =
  | { type: "airframe"; data: DetectedAirframe }
  | { type: "motor_telemetry"; data: MotorTelemetryPayload }
  | { type: "motor_alert"; data: { alert: MotorAlert | null; frame: MotorFrameSummary | null } };

function summary(f: DetectedAirframe | null): MotorFrameSummary | null {
  if (!f) return null;
  const { frameClass, frameClassName, frameTypeName, motorCount, motorCountSource, motorLossTolerant, status, warnings } = f;
  return { frameClass, frameClassName, frameTypeName, motorCount, motorCountSource, motorLossTolerant, status, warnings };
}

export class MotorTelemetryPipeline {
  private frame: DetectedAirframe | null = null;
  private monitor = new MotorHealthMonitor();
  private lastEmitAt = 0;

  getFrame(): DetectedAirframe | null {
    return this.frame;
  }

  getMonitor(): MotorHealthMonitor {
    return this.monitor;
  }

  handleRow(row: any, now: number = Date.now()): PipelineEvent[] {
    if (!row || typeof row !== "object") return [];
    if (row.type === "frame") {
      const params = row.params && typeof row.params === "object" ? row.params : {};
      this.frame = detectAirframe(params);
      const f = this.frame;
      this.monitor.setFrame(
        f.motorCount
          ? { motorCount: f.motorCount, motors: motorChannels(f), motorLossTolerant: f.motorLossTolerant, pwmMin: f.pwmMin, pwmMax: f.pwmMax, spinMax: f.spinMax }
          : null,
      );
      return [{ type: "airframe", data: f }];
    }
    if (row.type === "statustext") {
      this.monitor.onStatusText(String(row.text ?? ""), now);
      return [];
    }
    if (row.type !== "motors") return [];
    const servo: Array<number | null> = Array.isArray(row.servo)
      ? row.servo.map((v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null))
      : [];
    const esc: Array<EscReading | null> = [];
    if (row.esc && typeof row.esc === "object") {
      for (const [k, e] of Object.entries(row.esc as Record<string, any>)) {
        const idx = Number(k);
        if (!Number.isInteger(idx) || idx < 0 || idx > 63 || !e || typeof e !== "object") continue;
        const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
        esc[idx] = { rpm: n(e.rpm), temp: n(e.temp), current: n(e.current), voltage: n(e.voltage), at: now - Math.max(0, n(e.ageMs) ?? 0) };
      }
    }
    const armed = row.armed === true;
    const fin = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
    const upd = this.monitor.update({ t: now, armed, servo, esc, roll: fin(row.roll), pitch: fin(row.pitch), climb: fin(row.climb) });
    const out: PipelineEvent[] = [];
    const due = now - this.lastEmitAt >= 1000 / MOTOR_TELEMETRY_HZ;
    if (due || upd.alertChanged) {
      this.lastEmitAt = now;
      out.push({
        type: "motor_telemetry",
        data: {
          source: "server_stream",
          armed,
          throttle: typeof row.throttle === "number" ? row.throttle : null,
          frame: summary(this.frame),
          motorCount: this.frame?.motorCount ?? null,
          motors: upd.motors,
          alert: upd.alert,
        },
      });
    }
    if (upd.alertChanged) out.push({ type: "motor_alert", data: { alert: upd.alert, frame: summary(this.frame) } });
    return out;
  }
}
