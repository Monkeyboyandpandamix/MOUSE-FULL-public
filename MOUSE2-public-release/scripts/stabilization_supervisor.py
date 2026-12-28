#!/usr/bin/env python3
"""Wind-envelope supervisor: works WITH the flight controller, never against it.

Replaces the browser stick-correction path (STAB-1). That path sent
MANUAL_CONTROL corrections at ~1 Hz, treated the controller's lean into the
wind as an error, and in ArduCopter SITL pushed a LOITER hover ~50 m downwind.

What this does instead
----------------------
The flight controller's attitude and position loops run at hundreds of Hz and
hold position far better than anything on the ground can. What it cannot do is
notice that it has run out of authority: when the wind needs more lean than the
controller is allowed (ATC_ANGLE_MAX / PSC_ANGLE_MAX, or less when thrust is
limited), ArduCopter keeps leaning at the limit and is carried downwind. It has
no failsafe for this (checked against ArduCopter 4.7 source: crash_check.cpp
only reports thrust loss; there is no wind failsafe).

This supervisor watches for that one situation, with airframe-independent
signals only (lean as a fraction of the vehicle's own lean limit, throttle,
and the vehicle moving AGAINST the direction it is pushing), and then gives the
controller something it CAN do, through its own modes:

  1. GUIDED, position target = the point where the vehicle was last holding,
     a step lower. Wind is weaker near the ground (boundary layer), so a lower
     altitude may be inside the envelope; the controller then flies back on its
     own. Steps repeat while the vehicle still loses ground AND the last step
     helped (it is carried away clearly slower than before the step), never
     below the operator's floor altitude, never upward.
  2. A step that did not help (no weaker wind below), or the floor reached
     while still losing ground: LAND (ArduCopter's own landing).
  3. Back at the hold point with margin: return to the mode the operator had
     (LOITER / POSHOLD / BRAKE) and keep monitoring.

It never sends stick input, attitude or rate targets, never writes parameters,
acts only in LOITER / POSHOLD / BRAKE (and its own GUIDED), and yields for good
the moment the mode changes to anything it did not command (pilot mode switch,
an FC failsafe, a geofence action, another GCS). Without --act it only reports
what it would do (advisory).

ArduPilot copters only (quad/hexa/octa/tri/coax/heli): PX4 and other vehicle
types are refused at start with a clear message.

Output: JSON lines on stdout ({"type":"status"|"event"|"error", ...}).
stdin: {"cmd":"stop"} ends the program (a vehicle held in GUIDED stays holding).
"""
import argparse
import json
import math
import os
import select
import sys
import time
from dataclasses import dataclass, field
from typing import List, Optional, Tuple

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

MAV_AUTOPILOT_ARDUPILOTMEGA = 3
MAV_AUTOPILOT_PX4 = 12
MAV_AUTOPILOT_INVALID = 8
# MAV_TYPE values of rotorcraft that ArduCopter flies.
COPTER_TYPES = {2: "quadrotor", 3: "coaxial", 4: "helicopter", 13: "hexarotor", 14: "octorotor", 15: "tricopter"}
HOLD_MODES = ("LOITER", "POSHOLD", "BRAKE")
MAV_FRAME_GLOBAL_RELATIVE_ALT_INT = 6
# SET_POSITION_TARGET type_mask: use position and yaw; ignore velocity,
# acceleration and yaw rate.
POSITION_YAW_MASK = 8 | 16 | 32 | 64 | 128 | 256 | 2048
LINK_ID_SUPERVISOR = 4  # signing stream (mavlink_common uses 0-2, follow 3)
EARTH_M_PER_DEG = 111_320.0


# --------------------------------------------------------------------- pure law

@dataclass
class Config:
    floor_alt_m: float = 10.0      # never command below this (relative to home)
    act: bool = False              # False = advisory only
    lean_trip: float = 0.8         # lean / lean limit that counts as "at the limit"
    lean_clear: float = 0.65       # below this the controller has margin again
    throttle_trip: float = 85.0    # % (VFR_HUD.throttle); thrust-limited
    back_speed_ms: float = 0.3     # moving against the push at least this fast
    drift_trip_m: float = 3.0      # and at least this far from the hold point
    trip_s: float = 3.0            # all of the above, sustained
    step_frac: float = 0.3         # each step: 30 % of the height above the floor
    min_step_m: float = 3.0
    dwell_s: float = 4.0           # at a step's altitude this long before judging it
    land_after_s: float = 8.0      # at the floor and still losing this long -> LAND
    no_gain_frac: float = 0.8      # a step that leaves the drift-away speed above 80 % of before did not help
    recover_err_m: float = 1.5     # back within this of the hold point ...
    recover_s: float = 5.0         # ... with margin for this long -> hand back
    resend_s: float = 1.0          # re-send the GUIDED target this often
    mode_grace_s: float = 4.0      # time allowed for a commanded mode to show up
    min_airborne_alt_m: float = 2.0

    def validate(self) -> "Config":
        if not (2.0 <= self.floor_alt_m <= 120.0):
            raise ValueError("floor altitude must be between 2 and 120 m")
        return self


@dataclass
class Sample:
    t: float
    armed: bool
    mode: str
    lat: float
    lon: float
    alt: float          # m above home
    vn: float           # m/s north
    ve: float           # m/s east
    roll: float         # rad
    pitch: float        # rad
    yaw: float          # rad
    throttle: Optional[float] = None  # %


def lean_deg(roll: float, pitch: float) -> float:
    """Tilt of the thrust axis from vertical."""
    c = max(-1.0, min(1.0, math.cos(roll) * math.cos(pitch)))
    return math.degrees(math.acos(c))


def thrust_dir_ne(roll: float, pitch: float, yaw: float) -> Tuple[float, float]:
    """Horizontal (north, east) direction the thrust pushes, unit length or (0, 0).

    Thrust is along -z body. Body z in NED is the third column of the ZYX
    rotation matrix; nose down (pitch < 0) at yaw 0 pushes north.
    """
    cr, sr, cp, sp, cy, sy = math.cos(roll), math.sin(roll), math.cos(pitch), math.sin(pitch), math.cos(yaw), math.sin(yaw)
    n = -(cy * sp * cr + sy * sr)
    e = -(sy * sp * cr - cy * sr)
    h = math.hypot(n, e)
    return (n / h, e / h) if h > 1e-6 else (0.0, 0.0)


def offset_m(lat0: float, lon0: float, lat: float, lon: float) -> Tuple[float, float]:
    dn = (lat - lat0) * EARTH_M_PER_DEG
    de = (lon - lon0) * EARTH_M_PER_DEG * math.cos(math.radians(lat0))
    return dn, de


class EnvelopeSupervisor:
    """State machine. update() returns the commands to send, as tuples:
    ("mode", name) | ("target", lat, lon, alt, yaw_rad)."""

    def __init__(self, cfg: Config, lean_limit_deg: float):
        self.cfg = cfg.validate()
        if not (5.0 <= lean_limit_deg <= 80.0):
            raise ValueError("lean limit must be between 5 and 80 deg")
        self.lean_limit = lean_limit_deg
        self.state = "monitoring"   # monitoring | descending | holding | landing | yielded
        self.reason = ""
        self.anchor: Optional[Tuple[float, float]] = None
        self.ratio_f: Optional[float] = None
        self.trip_since: Optional[float] = None
        self.pre_mode: Optional[str] = None
        self.target_alt: Optional[float] = None
        self.yaw_hold = 0.0
        self.commanded_mode: Optional[str] = None
        self.commanded_at = 0.0
        self.at_alt_since: Optional[float] = None
        self.recover_since: Optional[float] = None
        self.last_send = -1e9
        self.last_t: Optional[float] = None
        self.dist_prev: Optional[float] = None
        self.dist_rate = 0.0
        self.rate_ref = 0.0
        self.actions = 0
        self.last: dict = {}
        self.advice = ""
        self.limited = False

    # -- helpers
    def _mode_cmd(self, name: str, t: float) -> tuple:
        self.commanded_mode = name
        self.commanded_at = t
        self.actions += 1
        return ("mode", name)

    def _target(self, t: float) -> tuple:
        self.last_send = t
        lat, lon = self.anchor
        return ("target", lat, lon, self.target_alt, self.yaw_hold)

    def _next_alt(self, alt: float) -> float:
        floor = self.cfg.floor_alt_m
        step = max(self.cfg.min_step_m, self.cfg.step_frac * (alt - floor))
        return max(floor, min(alt, alt - step))

    def update(self, s: Sample) -> List[tuple]:
        cfg = self.cfg
        out: List[tuple] = []
        dt = 0.0 if self.last_t is None else max(0.0, s.t - self.last_t)
        self.last_t = s.t

        lean = lean_deg(s.roll, s.pitch)
        ratio = lean / self.lean_limit
        a = 1.0 if self.ratio_f is None else min(1.0, dt / 1.5)
        self.ratio_f = ratio if self.ratio_f is None else self.ratio_f + a * (ratio - self.ratio_f)
        tn, te = thrust_dir_ne(s.roll, s.pitch, s.yaw)
        speed = math.hypot(s.vn, s.ve)
        back = -(s.vn * tn + s.ve * te)  # >0: moving opposite to the push
        airborne = s.armed and s.alt >= cfg.min_airborne_alt_m
        saturated = self.ratio_f >= cfg.lean_trip or (s.throttle is not None and s.throttle >= cfg.throttle_trip)
        steady = self.ratio_f < cfg.lean_clear and speed < 1.0

        # Hold point: the last place the controller was holding with margin.
        if self.state == "monitoring" and airborne and s.mode in HOLD_MODES and (steady or self.anchor is None):
            self.anchor = (s.lat, s.lon)
        if self.state == "monitoring" and (not airborne or s.mode not in HOLD_MODES):
            self.anchor = (s.lat, s.lon) if airborne else None
        dist = 0.0
        if self.anchor:
            dn, de = offset_m(self.anchor[0], self.anchor[1], s.lat, s.lon)
            dist = math.hypot(dn, de)
        if self.dist_prev is not None and dt > 0:
            self.dist_rate += min(1.0, dt / 2.0) * ((dist - self.dist_prev) / dt - self.dist_rate)
        self.dist_prev = dist

        losing = saturated and back >= cfg.back_speed_ms and dist >= cfg.drift_trip_m
        self.limited = losing

        # Any mode we did not command ends our authority for this run.
        if self.state in ("descending", "holding", "landing"):
            expected = self.commanded_mode
            if s.mode != expected and s.t - self.commanded_at > cfg.mode_grace_s:
                self.state = "yielded"
                self.reason = f"mode changed to {s.mode} (not by the supervisor): operator or flight controller has control"
            elif not s.armed:
                self.state = "monitoring" if self.state != "landing" else "landed"
                self.reason = "disarmed"

        if self.state == "monitoring":
            if airborne and s.mode in HOLD_MODES and losing:
                self.trip_since = self.trip_since if self.trip_since is not None else s.t
            else:
                self.trip_since = None
            tripped = self.trip_since is not None and s.t - self.trip_since >= cfg.trip_s
            if tripped:
                at_floor = s.alt <= cfg.floor_alt_m + 0.5
                if at_floor:
                    self.advice = "At the floor altitude and losing ground to the wind: land."
                else:
                    self.advice = (f"Losing ground to the wind at the lean limit: descend toward "
                                   f"{self._next_alt(s.alt):.0f} m (floor {cfg.floor_alt_m:.0f} m) and return to the hold point, or land.")
                if cfg.act:
                    self.pre_mode = s.mode
                    self.yaw_hold = s.yaw
                    if at_floor:
                        self.state = "landing"
                        self.reason = "at floor altitude and still losing ground"
                        out.append(self._mode_cmd("LAND", s.t))
                    else:
                        self.state = "descending"
                        self.reason = "lean limit reached and drifting downwind"
                        self.rate_ref = max(self.dist_rate, cfg.back_speed_ms)
                        self.target_alt = self._next_alt(s.alt)
                        self.at_alt_since = None
                        out.append(self._mode_cmd("GUIDED", s.t))
                        out.append(self._target(s.t))
            elif losing:
                self.advice = "At the lean limit and drifting: watching."
            elif saturated:
                self.advice = "Close to the lean/thrust limit; the flight controller is still holding."
            else:
                self.advice = ""

        elif self.state in ("descending", "holding"):
            if s.t - self.last_send >= cfg.resend_s:
                out.append(self._target(s.t))
            if self.state == "descending" and abs(s.alt - self.target_alt) < 1.0:
                self.at_alt_since = self.at_alt_since if self.at_alt_since is not None else s.t
            if self.at_alt_since is not None and s.t - self.at_alt_since >= cfg.dwell_s:
                still_losing = saturated and self.dist_rate > -0.2 and dist >= cfg.recover_err_m
                # Did going lower help? If the vehicle is carried away about as
                # fast as before the step, the air below is no calmer (no wind
                # gradient): more steps only waste time, so land now.
                no_better = self.dist_rate >= cfg.no_gain_frac * self.rate_ref
                if still_losing and no_better:
                    self.state = "landing"
                    self.reason = (f"descending did not help (still carried away at {self.dist_rate:.1f} m/s, "
                                   f"{self.rate_ref:.1f} m/s before): landing")
                    out.append(self._mode_cmd("LAND", s.t))
                elif still_losing and self.target_alt > cfg.floor_alt_m + 0.1:
                    self.rate_ref = self.dist_rate
                    self.target_alt = self._next_alt(self.target_alt)
                    self.at_alt_since = None
                    self.state = "descending"
                    self.reason = "still losing ground: next step down"
                    out.append(self._target(s.t))
                elif still_losing and s.t - self.at_alt_since >= cfg.dwell_s + cfg.land_after_s:
                    self.state = "landing"
                    self.reason = "at floor altitude and still losing ground"
                    out.append(self._mode_cmd("LAND", s.t))
                elif not still_losing:
                    self.state = "holding"
            if self.state in ("descending", "holding"):
                if dist <= cfg.recover_err_m and self.ratio_f < cfg.lean_clear:
                    self.recover_since = self.recover_since if self.recover_since is not None else s.t
                else:
                    self.recover_since = None
                if self.recover_since is not None and s.t - self.recover_since >= cfg.recover_s:
                    back_to = self.pre_mode or "LOITER"
                    self.state = "monitoring"
                    self.reason = f"recovered at {s.alt:.1f} m: handed back to {back_to}"
                    self.trip_since = None
                    self.recover_since = None
                    out.append(self._mode_cmd(back_to, s.t))
                    self.commanded_mode = None
            self.advice = {
                "descending": f"Descending to {self.target_alt:.0f} m and returning to the hold point (GUIDED).",
                "holding": f"Holding the hold point at {self.target_alt:.0f} m (GUIDED).",
            }.get(self.state, self.advice)

        lean_from = math.degrees(math.atan2(te, tn)) % 360 if (tn or te) else None
        self.last = {
            "state": self.state,
            "reason": self.reason,
            "advice": self.advice,
            "act": cfg.act,
            "mode": s.mode,
            "armed": s.armed,
            "alt": round(s.alt, 2),
            "leanDeg": round(lean, 1),
            "leanLimitDeg": round(self.lean_limit, 1),
            "leanRatio": round(self.ratio_f, 2),
            # The controller leans into the wind: this is where the wind comes from.
            "windFromDeg": round(lean_from) if lean_from is not None and lean > 2.0 else None,
            "throttle": s.throttle,
            "holdErrorM": round(dist, 2),
            "awayRateMs": round(self.dist_rate, 2),
            "losingGround": losing,
            "targetAlt": None if self.target_alt is None or self.state not in ("descending", "holding") else round(self.target_alt, 1),
            "floorAlt": cfg.floor_alt_m,
            "actions": self.actions,
        }
        return out


# ------------------------------------------------------------------------- I/O

def lean_limit_from_params(params: dict) -> float:
    """Effective lean limit (deg) of the position controller.

    ArduCopter 4.7: ATC_ANGLE_MAX (deg) and PSC_ANGLE_MAX (deg, 0 = use ATC);
    older firmware: ANGLE_MAX (centidegrees). Defaults to 30 deg (the 4.7
    default) when nothing could be read.
    """
    atc = params.get("ATC_ANGLE_MAX")
    if atc is None and params.get("ANGLE_MAX") is not None:
        atc = float(params["ANGLE_MAX"]) / 100.0
    limit = float(atc) if atc and float(atc) > 0 else 30.0
    psc = params.get("PSC_ANGLE_MAX")
    if psc is not None and float(psc) > 0:
        limit = min(limit, float(psc))
    return limit


def check_vehicle(autopilot: int, mav_type: int) -> Optional[str]:
    """None if supported, else the reason it is refused."""
    if autopilot == MAV_AUTOPILOT_PX4:
        return ("PX4 is not supported by the wind-envelope supervisor yet (it relies on ArduCopter's GUIDED "
                "position targets and mode names; PX4 behaviour has not been verified). Nothing was sent.")
    if autopilot != MAV_AUTOPILOT_ARDUPILOTMEGA:
        return f"Unsupported autopilot (MAV_AUTOPILOT {autopilot}); only ArduPilot copters are supported."
    if mav_type not in COPTER_TYPES:
        return f"Unsupported vehicle type (MAV_TYPE {mav_type}); only ArduPilot copters are supported."
    return None


def emit(obj: dict) -> None:
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()


class Link:
    def __init__(self, connection: str, timeout: float):
        from pymavlink import mavutil
        import mavlink_common as mc
        self.mavutil = mavutil
        self.mav = mc.open_mavlink(mavutil, mc.parse_connection(connection), link_id=LINK_ID_SUPERVISOR)
        deadline = time.time() + timeout
        self.hb = None
        while time.time() < deadline:
            hb = self.mav.recv_match(type="HEARTBEAT", blocking=True, timeout=1)
            if hb is not None and hb.autopilot != MAV_AUTOPILOT_INVALID:
                self.hb = hb
                self.mav.target_system = hb.get_srcSystem()
                self.mav.target_component = hb.get_srcComponent()
                break
        if self.hb is None:
            raise RuntimeError(mc.no_heartbeat_message())
        self.msgs = {}

    def request_streams(self):
        m = self.mav
        for msg_id, us in ((30, 100_000), (33, 200_000), (74, 200_000)):  # ATTITUDE, GLOBAL_POSITION_INT, VFR_HUD
            m.mav.command_long_send(m.target_system, m.target_component, 511, 0, msg_id, us, 0, 0, 0, 0, 0)

    def read_params(self, names, timeout=6.0):
        out = {}
        for n in names:
            for _ in range(2):
                self.mav.mav.param_request_read_send(self.mav.target_system, self.mav.target_component, n.encode(), -1)
                end = time.time() + timeout / 2
                got = False
                while time.time() < end:
                    msg = self.mav.recv_match(type="PARAM_VALUE", blocking=True, timeout=0.5)
                    if msg is None:
                        continue
                    pid = msg.param_id.decode() if isinstance(msg.param_id, bytes) else str(msg.param_id)
                    if pid.rstrip("\x00") == n:
                        out[n] = float(msg.param_value)
                        got = True
                        break
                if got:
                    break
        return out

    def pump(self, seconds):
        end = time.time() + seconds
        while True:
            left = end - time.time()
            if left <= 0:
                return
            msg = self.mav.recv_match(blocking=True, timeout=min(0.05, left))
            if msg is None:
                continue
            t = msg.get_type()
            if t == "HEARTBEAT" and (msg.get_srcSystem() != self.mav.target_system or msg.autopilot == MAV_AUTOPILOT_INVALID):
                continue
            self.msgs[t] = msg

    def sample(self) -> Optional[Sample]:
        hb, att, pos = self.msgs.get("HEARTBEAT"), self.msgs.get("ATTITUDE"), self.msgs.get("GLOBAL_POSITION_INT")
        if not (hb and att and pos) or (pos.lat == 0 and pos.lon == 0):
            return None
        hud = self.msgs.get("VFR_HUD")
        return Sample(
            t=time.monotonic(),
            armed=bool(hb.base_mode & 128),
            mode=self.mav.flightmode,
            lat=pos.lat / 1e7, lon=pos.lon / 1e7, alt=pos.relative_alt / 1000.0,
            vn=pos.vx / 100.0, ve=pos.vy / 100.0,
            roll=att.roll, pitch=att.pitch, yaw=att.yaw,
            throttle=float(hud.throttle) if hud is not None else None,
        )

    def send(self, cmd):
        m = self.mav
        if cmd[0] == "mode":
            mapping = m.mode_mapping() or {}
            if cmd[1] not in mapping:
                raise RuntimeError(f"vehicle has no {cmd[1]} mode")
            m.set_mode(mapping[cmd[1]])
        elif cmd[0] == "target":
            _, lat, lon, alt, yaw = cmd
            m.mav.set_position_target_global_int_send(
                0, m.target_system, m.target_component, MAV_FRAME_GLOBAL_RELATIVE_ALT_INT, POSITION_YAW_MASK,
                int(round(lat * 1e7)), int(round(lon * 1e7)), float(alt), 0, 0, 0, 0, 0, 0, float(yaw), 0)


def read_stdin_stop() -> bool:
    try:
        r, _, _ = select.select([sys.stdin], [], [], 0)
    except (ValueError, OSError):
        return False
    if not r:
        return False
    line = sys.stdin.readline()
    if line == "":
        return True  # parent closed stdin
    try:
        return json.loads(line).get("cmd") == "stop"
    except (ValueError, AttributeError):
        return False


def cmd_run(args) -> int:
    cfg = Config(floor_alt_m=args.floor_alt, act=args.act)
    try:
        cfg.validate()
    except ValueError as e:
        emit({"type": "error", "success": False, "error": str(e)})
        return 2
    try:
        link = Link(args.connection, args.timeout)
    except Exception as e:  # noqa: BLE001 - reported to the operator
        emit({"type": "error", "success": False, "error": str(e)})
        return 1
    refusal = check_vehicle(int(link.hb.autopilot), int(link.hb.type))
    if refusal:
        emit({"type": "status", "state": "refused", "reason": refusal, "act": cfg.act})
        return 3
    params = link.read_params(["ATC_ANGLE_MAX", "ANGLE_MAX", "PSC_ANGLE_MAX"])
    limit = lean_limit_from_params(params)
    sup = EnvelopeSupervisor(cfg, limit)
    link.request_streams()
    emit({"type": "event", "event": "started", "act": cfg.act, "leanLimitDeg": limit, "floorAlt": cfg.floor_alt_m,
          "vehicle": COPTER_TYPES[int(link.hb.type)], "paramsRead": sorted(params)})
    last_status = 0.0
    last_target_alt = None
    last_stream_req = time.time()
    end = time.time() + args.max_s if args.max_s else None
    while True:
        link.pump(0.1)
        if read_stdin_stop() or (end and time.time() > end):
            emit({"type": "status", **sup.last, "state": "stopped", "reason": "stopped"})
            return 0
        if time.time() - last_stream_req > 15:
            link.request_streams()  # cheap; survives an FC reboot
            last_stream_req = time.time()
        s = link.sample()
        if s is None:
            continue
        for cmd in sup.update(s):
            try:
                link.send(cmd)
            except Exception as e:  # noqa: BLE001
                emit({"type": "error", "error": str(e)})
                continue
            if cmd[0] == "mode":
                emit({"type": "event", "event": "mode", "mode": cmd[1], "reason": sup.reason, "alt": round(s.alt, 2)})
            elif cmd[3] != last_target_alt:
                last_target_alt = cmd[3]
                emit({"type": "event", "event": "target", "alt": round(cmd[3], 1), "reason": sup.reason})
        if time.time() - last_status >= 1.0:
            emit({"type": "status", **sup.last})
            last_status = time.time()


def main(argv=None) -> int:
    p = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    sub = p.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("run")
    r.add_argument("--connection", required=True)
    r.add_argument("--floor-alt", type=float, default=10.0)
    r.add_argument("--act", action="store_true", help="send mode changes and GUIDED targets (else advisory only)")
    r.add_argument("--timeout", type=float, default=15.0)
    r.add_argument("--max-s", type=float, default=0.0, help="stop after this many seconds (tests)")
    args = p.parse_args(argv)
    return cmd_run(args)


if __name__ == "__main__":
    sys.exit(main())
