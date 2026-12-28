// SITL helper: read a probe (scripts/mavlink_gps_denied.py probe output) on
// stdin and print {capability, plan} from shared/gpsDenied.ts, the same code
// the /api/gps-denied/configure route runs.
import { assessCapability, planSourceConfiguration, type NavProbe } from "../../shared/gpsDenied";

let raw = "";
process.stdin.on("data", (d) => (raw += d));
process.stdin.on("end", () => {
  const probe = JSON.parse(raw) as NavProbe;
  const capability = assessCapability(probe);
  // MOUSE_PLAN_OPTIONS: JSON PlanOptions (e.g. {"visionFitted": true} for a PX4 VIO on another link).
  const plan = planSourceConfiguration(capability, probe.params, JSON.parse(process.env.MOUSE_PLAN_OPTIONS || "{}"));
  process.stdout.write(JSON.stringify({ capability, plan }) + "\n");
});
