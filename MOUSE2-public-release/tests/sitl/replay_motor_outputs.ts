/**
 * Replays recordings from tests/sitl/record_motor_outputs.py through the server's
 * motor pipeline (server/services/motorTelemetry.ts) and prints, per phase, the
 * imbalance figures the output rule works on and every alert raised. The
 * evidence behind the thresholds in shared/motorHealth.ts (FRAME-HW).
 *
 *   npx tsx tests/sitl/replay_motor_outputs.ts <recording.jsonl> [...]
 *
 * Recordings made before the stream put attitude/climb in its motors rows get
 * them from the latest telemetry row, as the stream does now.
 */
import { readFileSync } from "node:fs";
import { MotorTelemetryPipeline } from "../../server/services/motorTelemetry";

export interface ReplayPhase {
  phase: string;
  rows: number;
  /** Peak of the rule's filtered imbalance figure for the top motor. */
  peakScore: number;
  peakTop: number;
  maxTiltDeg: number;
  alerts: Array<{ atS: number; level: string; motor: number | null; source: string }>;
}

export function replay(lines: string[]): ReplayPhase[] {
  const p = new MotorTelemetryPipeline();
  let phase = "boot";
  let phaseStart = 0;
  let att: Record<string, number> = {};
  const out: ReplayPhase[] = [];
  let cur: ReplayPhase = { phase, rows: 0, peakScore: 0, peakTop: 0, maxTiltDeg: 0, alerts: [] };
  out.push(cur);
  for (const line of lines) {
    if (!line.trim()) continue;
    const d = JSON.parse(line);
    const now = Math.round(d.w * 1000);
    if (d.mark) {
      phase = d.mark;
      phaseStart = now;
      cur = { phase, rows: 0, peakScore: 0, peakTop: 0, maxTiltDeg: 0, alerts: [] };
      out.push(cur);
      continue;
    }
    const row = d.row;
    if (row.type === "telemetry") {
      att = {};
      if (typeof row.roll === "number") att.roll = row.roll;
      if (typeof row.pitch === "number") att.pitch = row.pitch;
      if (typeof row.verticalSpeed === "number") att.climb = row.verticalSpeed;
      continue;
    }
    const r = row.type === "motors" ? { ...att, ...row } : row;
    for (const ev of p.handleRow(r, now)) {
      if (ev.type === "motor_alert" && ev.data.alert) {
        const a = ev.data.alert;
        cur.alerts.push({ atS: (now - phaseStart) / 1000, level: a.level, motor: a.motor, source: a.source });
      }
    }
    if (row.type === "motors" && row.armed) {
      cur.rows += 1;
      const dbg = p.getMonitor().debug();
      if (dbg) {
        cur.peakScore = Math.max(cur.peakScore, dbg.score);
        cur.peakTop = Math.max(cur.peakTop, dbg.top);
      }
      cur.maxTiltDeg = Math.max(cur.maxTiltDeg, Math.abs(r.roll ?? 0), Math.abs(r.pitch ?? 0));
    }
  }
  return out.filter((ph) => ph.rows > 0 || ph.alerts.length > 0);
}

if (process.argv[1] && /replay_motor_outputs\.ts$/.test(process.argv[1])) {
  for (const file of process.argv.slice(2)) {
    console.log(`\n${file}`);
    console.log("phase".padEnd(34) + "rows  peakScore peakTop  tilt  alerts");
    for (const ph of replay(readFileSync(file, "utf-8").split("\n"))) {
      const alerts = ph.alerts.map((a) => `${a.level}/${a.source}/m${a.motor}@${a.atS.toFixed(1)}s`).join(" ");
      console.log(`${ph.phase.padEnd(34)}${String(ph.rows).padStart(4)}  ${ph.peakScore.toFixed(3).padStart(9)} ${ph.peakTop.toFixed(3).padStart(7)} ${ph.maxTiltDeg.toFixed(1).padStart(5)}  ${alerts}`);
    }
  }
}
