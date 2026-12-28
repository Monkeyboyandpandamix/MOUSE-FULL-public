"""Follow state machine and setpoint law. Pure logic: no I/O, injectable clock.

Control strategy (verified against ArduCopter 4.7 source, mode_guided.cpp and
GCS_MAVLink_Copter.cpp handle_message_set_position_target_global_int):
GUIDED mode with position-only SET_POSITION_TARGET_GLOBAL_INT (velocity and
acceleration ignored -> ModeGuided::set_destination, the waypoint navigator).
A position-only destination never moves on its own: if our updates stop (link
loss, crash of this program) the vehicle stops at the last setpoint, which was
checked against the leash and the geofence. A position+velocity target would be
integrated forward by the FC for up to GUID_TIMEOUT (3 s), i.e. could leave the
leash. Yaw is sent with each setpoint (face the target). FOLLOW mode (23) was
not used: it needs the target to be a separate MAVLink system (FOLL_SYSID) and
computes the setpoint inside the FC, so the leash/geofence clamping here could
not be guaranteed. See docs/FOLLOW.md.

States: starting -> acquiring -> following <-> leash_limit / geofence_hold
        following -> target_lost -> searching -> following (same target seen again)
Terminal: stopped (reason), returning (RTL/LAND/LOITER commanded).

Lost target (owner decision 2026-12-07): the vehicle hovers where it is, in
GUIDED, and keeps looking until the same target is visible again (the identity
rule is in perception.py). GUIDED, not LOITER: in ArduCopter 4.7 a GUIDED
position target has no timeout (ModeGuided::pos_control_run only stops a yaw
*rate* after GUID_TIMEOUT), so the hold lasts; yaw can still be commanded with
each setpoint (LOITER takes yaw from the sticks); and resuming needs no mode
change, while any mode other than GUIDED still means "the pilot took over".
While hovering it only turns: it faces the last known / predicted target
position (`lost_hold_s`), then sweeps yaw +/- `search_yaw_deg` around it, with
the gimbal pitched at that point. It never translates toward the target: the
hold point is where the vehicle was when the target was lost (inside the
leash and the geofence, since every earlier setpoint was). The hover is not
timed out; it ends when the target is re-acquired or a safety stop fires
(pilot mode change, disarm, low battery -> RTL/LAND, link loss, operator stop,
video loss -> RTL after `video_lost_rtl_s`), so its length is bounded by
the battery.

Video lost (owner decision 2026-12-08, ground and companion mode alike): the
vehicle hovers the same way and RTL is commanded after `video_lost_rtl_s`
(default 300 s) unless the video comes back (looking again), the pilot changes
mode (pilot_override), or the operator stops / lands / returns (the follow
program is stopped) or selects a target (`cancel_video_rtl`: keeps hovering). The older lost actions (rtl, land, loiter, hold after
`search_s`) remain available when chosen explicitly.
"""
from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import List, Optional, Sequence, Tuple

from .geo import bearing_rad, horizontal_distance_m, ne_offset_m, offset_latlon, wrap_pi
from .safety import Leash, Zone, first_violation, path_violation

TERMINAL = ("stopped", "returning")
ENGAGED = ("following", "leash_limit", "geofence_hold", "target_lost", "searching")
LOST_ACTIONS = ("hover", "rtl", "land", "loiter", "hold")
# Modes from which an operator may start following (ArduCopter names). Never
# from the ground, never from a manual-throttle mode where GUIDED would surprise
# the pilot, never from AUTO (a mission is running) or RTL/LAND.
DEFAULT_ENGAGE_MODES = ("GUIDED", "LOITER", "POSHOLD", "BRAKE", "ALT_HOLD")
VIDEO_LOST_RTL_MIN_S = 5.0
VIDEO_LOST_RTL_MAX_S = 3600.0


@dataclass
class FollowConfig:
    standoff_m: float = 12.0
    min_standoff_m: float = 5.0
    height_m: float = 15.0
    max_speed_mps: float = 6.0
    lead_s: float = 1.0
    carrot_s: float = 2.5  # setpoint at most max_speed*carrot_s from the vehicle
    smoothing: float = 0.5  # low-pass on the desired setpoint (0 = none)
    occlusion_s: float = 1.5
    lost_hold_s: float = 5.0
    search_s: float = 10.0
    search_yaw_deg: float = 60.0
    lost_action: str = "hover"
    acquire_timeout_s: float = 30.0
    min_engage_alt_m: float = 5.0
    low_battery_pct: float = 25.0
    low_battery_action: str = "rtl"
    link_timeout_s: float = 3.0
    video_timeout_s: float = 2.0
    # Video lost while following (owner decision 2026-12-08): hover, then RTL
    # after this long unless the pilot/operator acts or the video returns.
    video_lost_rtl_s: float = 300.0
    mode_confirm_s: float = 3.0
    vehicle_wait_s: float = 15.0
    ground_mode: bool = False
    fixed_camera_pitch_deg: Optional[float] = None  # set when there is no gimbal
    camera_vfov_deg: float = 45.0
    engage_modes: Tuple[str, ...] = DEFAULT_ENGAGE_MODES

    def validate(self) -> "FollowConfig":
        checks = [
            (2.0 <= self.min_standoff_m <= self.standoff_m <= 100.0, "standoff must be 2-100 m and >= min standoff"),
            (2.0 <= self.height_m <= 500.0, "height must be 2-500 m"),
            (0.5 <= self.max_speed_mps <= 20.0, "max speed must be 0.5-20 m/s"),
            (0.0 <= self.lead_s <= 3.0, "lead must be 0-3 s"),
            (0.2 <= self.occlusion_s <= 10.0, "occlusion ride-through must be 0.2-10 s"),
            (0.0 <= self.lost_hold_s <= 60.0, "lost hold must be 0-60 s"),
            (0.0 <= self.search_s <= 120.0, "search must be 0-120 s"),
            (self.lost_action in LOST_ACTIONS, f"lost action must be one of {LOST_ACTIONS}"),
            (self.low_battery_action in ("rtl", "land", "none"), "low battery action must be rtl, land or none"),
            (0.0 <= self.low_battery_pct <= 80.0, "low battery threshold must be 0-80 %"),
            (2.0 <= self.min_engage_alt_m <= 100.0, "minimum engage altitude must be 2-100 m"),
            (not (self.lost_action == "hover" and self.low_battery_action == "none"),
             "hovering while the target is lost needs a low-battery action (rtl or land)"),
            (0.0 <= self.search_yaw_deg <= 180.0, "search yaw must be 0-180 degrees"),
            (VIDEO_LOST_RTL_MIN_S <= self.video_lost_rtl_s <= VIDEO_LOST_RTL_MAX_S,
             f"video-lost RTL delay must be {VIDEO_LOST_RTL_MIN_S:g}-{VIDEO_LOST_RTL_MAX_S:g} s"),
        ]
        for ok, msg in checks:
            if not ok:
                raise ValueError(msg)
        return self


@dataclass
class VehicleState:
    lat: float
    lon: float
    rel_alt: float
    yaw: float  # radians
    armed: bool
    mode: str
    heartbeat_age: float
    position_age: float = 0.0
    battery_pct: Optional[float] = None
    roll: float = 0.0
    pitch: float = 0.0
    height_agl: Optional[float] = None


@dataclass
class TargetEstimate:
    lat: float
    lon: float
    vn: float
    ve: float
    age_s: float  # since the last real measurement
    track_id: Optional[int] = None
    label: str = ""
    confidence: float = 0.0


@dataclass
class Action:
    kind: str  # set_mode | position | gimbal | speed
    mode: Optional[str] = None
    lat: float = 0.0
    lon: float = 0.0
    alt: float = 0.0
    yaw: Optional[float] = None
    pitch_deg: float = 0.0
    yaw_deg: float = 0.0
    speed: float = 0.0


class FollowController:
    def __init__(self, cfg: FollowConfig, leash: Leash, zones: Sequence[Zone] = ()):
        self.cfg = cfg.validate()
        if cfg.height_m > leash.max_altitude_m:
            raise ValueError("follow height is above the leash altitude")
        self.leash = leash
        self.zones = list(zones)
        self.state = "starting"
        self.reason = ""
        self.t_state = None
        self.t0: Optional[float] = None
        self.engage_t: Optional[float] = None
        self.mode_confirmed = False
        self.setpoint: Optional[Tuple[float, float, float]] = None
        self.desired: Optional[Tuple[float, float]] = None
        self.approach_u: Optional[Tuple[float, float]] = None
        self.hold_point: Optional[Tuple[float, float, float]] = None
        self.last_hold_sent = -1e9
        self.last_bearing: Optional[float] = None
        self.last_target: Optional[TargetEstimate] = None
        self.limit_detail = ""
        self.events: List[str] = []
        self.lost_t: Optional[float] = None
        self.video_lost_t: Optional[float] = None
        # The operator cancelled the video-lost RTL (selected a target): keep hovering.
        self.video_rtl_cancelled = False
        self.last_now: Optional[float] = None

    # ------------------------------------------------------------- helpers

    def _set(self, state: str, now: float, reason: str = "") -> None:
        if state != self.state or reason != self.reason:
            self.events.append(f"{self.state}->{state}" + (f" ({reason})" if reason else ""))
        if state != self.state:
            self.t_state = now
        self.state, self.reason = state, reason

    def stop(self, now: float, reason: str) -> None:
        if self.state not in TERMINAL:
            self._set("stopped", now, reason)

    @property
    def terminal(self) -> bool:
        return self.state in TERMINAL

    @property
    def engaged(self) -> bool:
        return self.state in ENGAGED

    def effective_standoff(self, height: float) -> float:
        """With a fixed camera, the horizontal distance at which the target sits at
        the image centre: height / tan(depression). Keeps it in the frame."""
        c = self.cfg
        p = c.fixed_camera_pitch_deg
        if p is not None and -85.0 <= p <= -5.0:
            d = height / math.tan(math.radians(-p))
            return max(c.min_standoff_m, min(d, 100.0))
        return c.standoff_m

    def _mode_action(self, mode: str) -> Action:
        return Action("set_mode", mode=mode)

    def _hold_actions(self, now: float, v: VehicleState, yaw: Optional[float]) -> List[Action]:
        """Hold the position where the hold began (re-sent every step), facing
        `yaw` or else the last bearing to the target."""
        if self.hold_point is None:
            lat, lon, alt, _ = self.leash.clamp(v.lat, v.lon, v.rel_alt)
            self.hold_point = (lat, lon, alt)
        self.last_hold_sent = now
        if yaw is None:
            yaw = self.last_bearing
        lat, lon, alt = self.hold_point
        self.setpoint = self.hold_point
        return [Action("position", lat=lat, lon=lon, alt=alt, yaw=yaw)]

    # ---------------------------------------------------------------- step

    def step(self, now: float, v: Optional[VehicleState], target: Optional[TargetEstimate],
             video_age_s: float = 0.0) -> List[Action]:
        if self.t0 is None:
            self.t0 = now
            self.t_state = now
        self.last_now = now
        if self.terminal:
            return []
        c = self.cfg

        if v is None:
            if now - self.t0 > c.vehicle_wait_s:
                self.stop(now, "no_vehicle_telemetry")
            return []

        # ---- conditions that end following, checked before anything is sent
        if v.heartbeat_age > c.link_timeout_s:
            self.stop(now, "link_lost")  # nothing can be sent; the FC's GCS failsafe applies
            return []
        if not v.armed:
            self.stop(now, "disarmed")
            return []
        if self.state == "starting":
            if v.rel_alt < c.min_engage_alt_m:
                self.stop(now, "not_airborne")  # never take off on our own
                return []
            if v.mode not in c.engage_modes:
                self.stop(now, f"mode_{v.mode.lower()}_not_allowed")
                return []
            self._set("acquiring", now)
        if self.state == "acquiring" and v.mode not in c.engage_modes:
            self.stop(now, "pilot_override")
            return []
        if self.engaged:
            if v.mode == "GUIDED":
                self.mode_confirmed = True
            elif self.mode_confirmed or (self.engage_t is not None and now - self.engage_t > c.mode_confirm_s):
                self.stop(now, "pilot_override" if self.mode_confirmed else "guided_refused")
                return []
        if v.battery_pct is not None and 0 <= v.battery_pct < c.low_battery_pct and c.low_battery_action != "none":
            acts = []
            if self.engaged:
                acts = [self._mode_action("RTL" if c.low_battery_action == "rtl" else "LAND")]
                self._set("returning", now, "low_battery")
            else:
                self.stop(now, "low_battery")
            return acts

        video_lost = video_age_s > c.video_timeout_s
        if video_lost and c.ground_mode and not self.engaged:
            # Ground station, not flying the vehicle yet: nothing to hold, end here.
            self.stop(now, "video_lost")
            return []

        have_target = target is not None and target.age_s <= c.occlusion_s and not video_lost
        if target is not None:
            self.last_target = target

        if self.state == "acquiring":
            if have_target:
                self.engage_t = now
                self.mode_confirmed = v.mode == "GUIDED"
                self._set("following", now)
                acts = [] if v.mode == "GUIDED" else [self._mode_action("GUIDED")]
                acts.append(Action("speed", speed=c.max_speed_mps))
                return acts + self._follow(now, v, target)
            if now - self.t_state > c.acquire_timeout_s:
                self.stop(now, "no_target")
            return []

        if self.state in ("following", "leash_limit", "geofence_hold"):
            if have_target:
                return self._follow(now, v, target)
            self._set("target_lost", now, "video_lost" if video_lost else "occluded")
            self.hold_point = None
            self.last_hold_sent = -1e9
            self.lost_t = now
            return self._lost_step(now, v, video_lost)

        if self.state in ("target_lost", "searching"):
            if have_target:
                self.hold_point = None
                self.lost_t = self.video_lost_t = None
                self.video_rtl_cancelled = False
                self._set("following", now)
                return self._follow(now, v, target)
            return self._lost_step(now, v, video_lost)
        return []

    def _look_point(self) -> Optional[Tuple[float, float]]:
        """Where the target was last seen, or is predicted to be (perception
        bounds the prediction in time)."""
        t = self.last_target
        return (t.lat, t.lon) if t is not None else None

    def _lost_step(self, now: float, v: VehicleState, video_lost: bool) -> List[Action]:
        """Target lost: hover at the hold point, face where it was, then sweep
        yaw around that bearing. Never translates toward it."""
        c = self.cfg
        if video_lost:
            # Owner decision 2026-12-08: hover, and RTL after video_lost_rtl_s
            # (default 5 min) unless the pilot changes mode, the operator stops,
            # lands, returns or selects a target, or the video comes back.
            if self.video_lost_t is None:
                self.video_lost_t = now
                self.video_rtl_cancelled = False
            if self.state != "target_lost" or self.reason != "video_lost":
                self._set("target_lost", now, "video_lost")
            if not self.video_rtl_cancelled and now - self.video_lost_t >= c.video_lost_rtl_s:
                self._set("returning", now, "video_lost_rtl")
                return [self._mode_action("RTL")]
        else:
            self.video_lost_t = None
            self.video_rtl_cancelled = False
            if self.state == "target_lost" and self.reason == "video_lost":
                self._set("target_lost", now, "occluded")
            if self.state == "target_lost" and now - (self.lost_t or now) >= c.lost_hold_s:
                if c.lost_action == "hover" or c.search_s > 0:
                    self._set("searching", now, "hovering" if c.lost_action == "hover" else "")
                else:
                    return self._lost_action(now, v, "target_lost")
            if self.state == "searching" and c.lost_action != "hover" and now - self.t_state >= c.search_s:
                return self._lost_action(now, v, "target_lost")
        if self.hold_point is None:
            lat, lon, alt, _ = self.leash.clamp(v.lat, v.lon, v.rel_alt)
            self.hold_point = (lat, lon, alt)
        hp = self.hold_point
        look = self._look_point()
        base = self.last_bearing if self.last_bearing is not None else v.yaw
        ground = None
        if look is not None:
            ground = horizontal_distance_m(hp[0], hp[1], look[0], look[1])
            if ground > 1.0:
                base = bearing_rad(hp[0], hp[1], look[0], look[1])
        yaw = base
        if self.state == "searching" and not video_lost:
            yaw = wrap_pi(base + math.radians(c.search_yaw_deg) * math.sin(2 * math.pi * (now - self.t_state) / 8.0))
        acts = self._hold_actions(now, v, yaw)
        h_agl = v.height_agl if v.height_agl is not None else v.rel_alt
        pitch = -math.degrees(math.atan2(max(0.0, h_agl), max(ground, 0.1))) if ground else -45.0
        acts.append(Action("gimbal", pitch_deg=max(-90.0, min(0.0, pitch)), yaw_deg=math.degrees(wrap_pi(yaw - v.yaw))))
        return acts

    def _lost_action(self, now: float, v: VehicleState, why: str) -> List[Action]:
        """An explicitly chosen lost action (not the default hover)."""
        a = self.cfg.lost_action
        if a == "hover":
            a = "rtl"
        if a == "hold":
            acts = self._hold_actions(now, v, None)
            self.stop(now, why)
            return acts
        self._set("returning", now, f"{why}_{a}")
        return [self._mode_action({"rtl": "RTL", "land": "LAND", "loiter": "LOITER"}[a])]

    def _follow(self, now: float, v: VehicleState, t: TargetEstimate) -> List[Action]:
        c = self.cfg
        lat0, lon0 = self.leash.centre_lat, self.leash.centre_lon
        # target and vehicle in leash-centred NE metres
        tn, te = ne_offset_m(lat0, lon0, t.lat, t.lon)
        lead = t.age_s + c.lead_s
        tn += t.vn * lead
        te += t.ve * lead
        vn_, ve_ = ne_offset_m(lat0, lon0, v.lat, v.lon)
        speed = math.hypot(t.vn, t.ve)
        if speed > 1.0:
            u = (t.vn / speed, t.ve / speed)  # sit behind a moving target
        else:
            dn, de = tn - vn_, te - ve_
            d = math.hypot(dn, de)
            u = (dn / d, de / d) if d > 1.0 else (self.approach_u or (math.cos(v.yaw), math.sin(v.yaw)))
        self.approach_u = u
        height = min(c.height_m, self.leash.max_altitude_m)
        standoff = self.effective_standoff(height)
        dn_, de_ = tn - standoff * u[0], te - standoff * u[1]
        if self.desired is not None and c.smoothing > 0:
            a = c.smoothing
            dn_ = a * self.desired[0] + (1 - a) * dn_
            de_ = a * self.desired[1] + (1 - a) * de_
        self.desired = (dn_, de_)
        # carrot: never more than max_speed * carrot_s from the vehicle
        rn, re = dn_ - vn_, de_ - ve_
        dist = math.hypot(rn, re)
        max_d = c.max_speed_mps * c.carrot_s
        if dist > max_d:
            rn, re = rn * max_d / dist, re * max_d / dist
        sp_lat, sp_lon = offset_latlon(lat0, lon0, vn_ + rn, ve_ + re)
        sp_lat, sp_lon, sp_alt, clamped = self.leash.clamp(sp_lat, sp_lon, height)
        # face the (un-led) target from where the vehicle is
        self.last_bearing = bearing_rad(v.lat, v.lon, t.lat, t.lon)
        yaw = self.last_bearing
        zone = first_violation(self.zones, sp_lat, sp_lon, sp_alt) or \
            path_violation(self.zones, v.lat, v.lon, sp_lat, sp_lon, sp_alt)
        if zone is not None:
            if self.state != "geofence_hold":
                self.hold_point = None
                self.last_hold_sent = -1e9
            self._set("geofence_hold", now, zone.name or zone.kind)
            self.limit_detail = zone.name
            # Hold where we are (inside the fence) and keep looking at the target.
            hp = self._hold_actions(now, v, yaw)
            return hp
        self.hold_point = None
        if clamped and self.leash.distance(sp_lat, sp_lon) >= self.leash.max_distance_m - self.leash.margin_m - 0.5:
            self._set("leash_limit", now, "distance")
        elif clamped and sp_alt != height:
            self._set("leash_limit", now, "altitude")
        else:
            self._set("following", now)
        self.setpoint = (sp_lat, sp_lon, sp_alt)
        acts = [Action("position", lat=sp_lat, lon=sp_lon, alt=sp_alt, yaw=yaw)]
        # Camera pitch to keep the target in frame (used when a gimbal is present).
        h_agl = v.height_agl if v.height_agl is not None else v.rel_alt
        ground = horizontal_distance_m(v.lat, v.lon, t.lat, t.lon)
        pitch = -math.degrees(math.atan2(max(0.0, h_agl), max(ground, 0.1)))
        rel_yaw = math.degrees(wrap_pi(yaw - v.yaw))
        acts.append(Action("gimbal", pitch_deg=max(-90.0, min(0.0, pitch)), yaw_deg=rel_yaw))
        return acts

    def video_rtl_pending(self) -> bool:
        return (self.state == "target_lost" and self.reason == "video_lost" and self.video_lost_t is not None
                and not self.video_rtl_cancelled)

    def cancel_video_rtl(self, now: float) -> bool:
        """An operator command (target selection) while the video is lost: keep
        hovering, no RTL at the end of the delay. Returns True if one was pending."""
        if not self.video_rtl_pending():
            return False
        self.video_rtl_cancelled = True
        self.events.append("video_lost RTL cancelled by the operator")
        return True

    def status(self) -> dict:
        s = {"state": self.state, "reason": self.reason, "events": self.events[-10:]}
        if self.state in ("target_lost", "searching") and self.lost_t is not None and self.last_now is not None:
            s["hovering"] = True
            s["lostForS"] = round(self.last_now - self.lost_t, 1)
        if self.state == "target_lost" and self.reason == "video_lost" and self.video_lost_t is not None \
                and self.last_now is not None:
            lost_for = self.last_now - self.video_lost_t
            s["videoLost"] = {
                "forS": round(lost_for, 1),
                "rtlAfterS": self.cfg.video_lost_rtl_s,
                "rtlInS": None if self.video_rtl_cancelled else round(max(0.0, self.cfg.video_lost_rtl_s - lost_for), 1),
                "rtlCancelled": self.video_rtl_cancelled,
            }
        if self.setpoint:
            s["setpoint"] = {"lat": self.setpoint[0], "lon": self.setpoint[1], "alt": self.setpoint[2]}
        if self.last_target:
            t = self.last_target
            s["target"] = {"lat": t.lat, "lon": t.lon, "vn": round(t.vn, 2), "ve": round(t.ve, 2),
                           "ageS": round(t.age_s, 2), "trackId": t.track_id, "label": t.label,
                           "confidence": round(t.confidence, 3)}
        s["leash"] = {"lat": self.leash.centre_lat, "lon": self.leash.centre_lon,
                      "maxDistanceM": self.leash.max_distance_m, "maxAltitudeM": self.leash.max_altitude_m}
        return s
