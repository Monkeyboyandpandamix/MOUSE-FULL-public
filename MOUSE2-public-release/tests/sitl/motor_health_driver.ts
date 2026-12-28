/**
 * SITL helper: runs the server's motor pipeline (server/services/motorTelemetry.ts,
 * the code the telemetry stream uses) on rows from scripts/mavlink_telemetry_stream.py
 * read from stdin, and prints every event as one JSON line. Used by test_sitl_frames.py.
 */
import { createInterface } from "node:readline";
import { MotorTelemetryPipeline } from "../../server/services/motorTelemetry";

const pipeline = new MotorTelemetryPipeline();
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let row: unknown;
  try {
    row = JSON.parse(line);
  } catch {
    return;
  }
  for (const ev of pipeline.handleRow(row)) {
    if (ev.type === "motor_telemetry") {
      const d = ev.data;
      process.stdout.write(JSON.stringify({ type: ev.type, armed: d.armed, motorCount: d.motorCount, outputs: d.motors.map((m) => m.pwm), status: d.motors.map((m) => m.status), alert: d.alert?.motor ?? null }) + "\n");
    } else {
      process.stdout.write(JSON.stringify(ev) + "\n");
    }
  }
});
