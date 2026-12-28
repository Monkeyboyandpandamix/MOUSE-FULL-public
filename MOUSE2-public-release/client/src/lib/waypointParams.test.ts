import { describe, expect, it } from "vitest";
import { buildActionParams, parseWaypointAltitude, type ActionFields } from "./waypointParams";

const defaults: ActionFields = {
  hoverTime: "10", patrolRadius: "30", servoChannel: "9", servoPwm: "1700", speedOverride: "5",
  roiLat: "29.7", roiLng: "-95.4", camTrigDistanceM: "20", mountPitchDeg: "0", mountRollDeg: "0", mountYawDeg: "0",
  homeLat: "29.7", homeLng: "-95.4", homeAlt: "15", jumpTargetSeq: "1", jumpRepeat: "2",
  conditionDelaySec: "5", conditionYawDeg: "90", conditionDistanceM: "20", conditionAltM: "20",
  customCommand: "16", customP1: "0", customP2: "0", customP3: "0", customP4: "0", customP5: "0", customP6: "0", customP7: "0",
};
const at = { index: 3, count: 3 };
const build = (action: string, over: Partial<ActionFields> = {}, pos = at) => buildActionParams(action, { ...defaults, ...over }, pos);

describe("parseWaypointAltitude", () => {
  it("keeps 0 and refuses blank, text and negatives", () => {
    expect(parseWaypointAltitude("0")).toEqual({ ok: true, value: 0 });
    expect(parseWaypointAltitude("45.5")).toEqual({ ok: true, value: 45.5 });
    for (const bad of ["", "abc", "-1", "Infinity"]) expect(parseWaypointAltitude(bad).ok).toBe(false);
  });
});

describe("buildActionParams", () => {
  it("builds numeric params for valid input", () => {
    expect(build("hover")).toEqual({ ok: true, params: { hoverTime: 10 } });
    expect(build("do_set_servo")).toEqual({ ok: true, params: { servoChannel: 9, servoPwm: 1700 } });
    expect(build("do_jump")).toEqual({ ok: true, params: { targetSeq: 1, repeatCount: 2 } });
    expect(build("flythrough")).toEqual({ ok: true, params: {} });
  });

  it("never produces NaN from a cleared field", () => {
    for (const [action, field] of [
      ["hover", "hoverTime"], ["patrol", "patrolRadius"], ["do_set_servo", "servoPwm"], ["do_change_speed", "speedOverride"],
      ["do_set_roi", "roiLat"], ["do_set_home", "homeLng"], ["do_jump", "jumpTargetSeq"], ["condition_delay", "conditionDelaySec"],
      ["custom_command", "customCommand"],
    ] as const) {
      const r = build(action, { [field]: "" });
      expect(r.ok, `${action} with blank ${field}`).toBe(false);
    }
  });

  it("treats blank custom params and mount angles as 0", () => {
    const r = build("custom_command", { customP3: "" });
    expect(r).toMatchObject({ ok: true, params: { param3: 0 } });
    expect(build("do_mount_control", { mountYawDeg: "" })).toMatchObject({ ok: true, params: { yawDeg: 0 } });
  });

  it("refuses values the vehicle would misread", () => {
    const bad: Array<[string, Partial<ActionFields>, RegExp]> = [
      ["hover", { hoverTime: "-5" }, /Hover time/],
      ["patrol", { patrolRadius: "0" }, /above 0/],
      ["do_set_servo", { servoChannel: "0" }, /channel/],
      ["do_set_servo", { servoPwm: "99999" }, /PWM/],
      ["do_set_servo", { servoChannel: "9.5" }, /whole/],
      ["do_change_speed", { speedOverride: "0" }, /Speed/],
      ["do_set_roi", { roiLat: "95" }, /latitude/],
      ["do_jump", { jumpRepeat: "-1" }, /Repeat/],
      ["do_jump", { jumpTargetSeq: "4" }, /at most 3/],
      ["do_jump", { jumpTargetSeq: "3" }, /own waypoint/],
      ["condition_delay", { conditionDelaySec: "1.5" }, /whole/],
      ["custom_command", { customCommand: "70000" }, /MAV_CMD/],
    ];
    for (const [action, over, msg] of bad) {
      const r = build(action, over);
      expect(r.ok, `${action} ${JSON.stringify(over)}`).toBe(false);
      if (!r.ok) expect(r.error).toMatch(msg);
    }
  });
});
