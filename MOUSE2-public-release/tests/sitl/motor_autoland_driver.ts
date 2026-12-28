/**
 * SITL helper for test_sitl_motor_autoland.py: the server's own telemetry
 * stream (server/services/telemetryStream.ts, spawning
 * scripts/mavlink_telemetry_stream.py on the stream link), motor pipeline and
 * critical-motor auto-LAND (server/services/motorAutoLand.ts, with the real
 * geofence dispatcher: scripts/mavlink_vehicle_control.py on the command link).
 * No HTTP and no browser: exactly the path that runs with the browser closed.
 * Only the drone record lookup is replaced (the command link comes from argv)
 * and the geofence check is off. Prints motor_alert / motor_autoland events
 * as JSON lines with a wall-clock `wallMs`.
 *
 *   node --import tsx tests/sitl/motor_autoland_driver.ts <stream link> <command link>
 * Needs PYTHON_PATH (pymavlink) and DATA_DIR (a scratch directory).
 */
const [streamConn, commandConn] = process.argv.slice(2);
if (!streamConn || !commandConn) {
  console.error("usage: motor_autoland_driver.ts <stream link> <command link>");
  process.exit(2);
}

const { startTelemetryStream, __setTelemetryStreamDepsForTests } = await import("../../server/services/telemetryStream");
const { __setMotorAutoLandDepsForTests } = await import("../../server/services/motorAutoLand");

__setTelemetryStreamDepsForTests({ enforce: (async () => {}) as any });
__setMotorAutoLandDepsForTests({ lookup: async () => ({ connectionString: commandConn }) });
startTelemetryStream({
  droneId: "sitl",
  connectionString: streamConn,
  commandConnectionString: commandConn,
  broadcast: (type, data: any) => {
    if (type === "motor_alert" || type === "motor_autoland") {
      process.stdout.write(JSON.stringify({ type, wallMs: Date.now(), ...data }) + "\n");
    }
  },
});
process.stdout.write(JSON.stringify({ type: "driver_ready", wallMs: Date.now() }) + "\n");
