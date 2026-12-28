// SITL helper: the same code the lost-link route runs (server/services/lostLink.ts,
// server/services/retrace.ts), for the Python SITL tests.
// stdin: {"autopilot", "mavType", "options", "items"?, "home"?, "wpRadius"?, "loiterRadius"?}
// stdout: {"plan", "mission"?, "points"?} or {"error"}.
import { isVtolMavType, parseLostLinkOptions, planLostLink, vehicleClassFromMavType } from "../../server/services/lostLink";
import { missionWithReturnPath, planeMinLegM } from "../../server/services/retrace";

let raw = "";
process.stdin.on("data", (d) => (raw += d));
process.stdin.on("end", () => {
  const input = JSON.parse(raw);
  const parsed = parseLostLinkOptions(input.options ?? {});
  if (!parsed.ok) return void process.stdout.write(JSON.stringify({ error: parsed.error }) + "\n");
  const planned = planLostLink(input.autopilot, vehicleClassFromMavType(input.mavType), parsed.options, { vtol: isVtolMavType(input.mavType) });
  if (!planned.ok) return void process.stdout.write(JSON.stringify({ error: planned.error }) + "\n");
  const out: Record<string, unknown> = { plan: planned.plan };
  if (planned.plan.retraceMethod === "plane-return-path") {
    const built = missionWithReturnPath(input.items, input.home, { minLegM: planeMinLegM(input.wpRadius, input.loiterRadius) });
    if (!built.ok) return void process.stdout.write(JSON.stringify({ error: built.error }) + "\n");
    out.mission = built.mission;
    out.points = built.points;
  }
  process.stdout.write(JSON.stringify(out) + "\n");
});
