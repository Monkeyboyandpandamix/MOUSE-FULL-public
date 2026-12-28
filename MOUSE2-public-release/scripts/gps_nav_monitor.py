"""GPS-health monitor for the server telemetry stream (mavlink_telemetry_stream.py).

Supervised fallback for GPS-denied navigation. The primary mechanism is the
on-board Lua switcher (scripts/ardupilot/mouse_gps_denied.lua), which works
without the ground link. While that script is reporting (NAMED_VALUE_FLOAT
GDN_SRC), this monitor only watches and raises operator events. When it is not
running and auto-switching is allowed, the monitor itself sends
MAV_CMD_SET_EKF_SOURCE_SET:
  * GPS unusable for LOST_S and source set 2 is a configured, healthy non-GPS
    set  -> set 2
  * GPS usable again for RETURN_S (or set 2 has failed and GPS is back for
    LOST_S) -> set 1
  * after a (re)start the active set is unknown (ArduPilot announces it only
    when it changes): once GPS has been usable for RETURN_S it sends set 1 once
    to confirm, so a vehicle left on set 2 is not assumed to be on set 1
It never switches when set 2 is not a non-GPS set or set 1 is not GPS: it then
only reports, and the flight controller's EKF failsafe (FS_EKF_ACTION) decides.

PX4 (autopilot 12) has no source sets: EKF2 fuses GPS, optical flow and vision
at the same time. On PX4 this monitor never sends anything (in particular not
the ArduPilot-only MAV_CMD_SET_EKF_SOURCE_SET) and never asks for EK3_*
parameters; it reports which sources EKF2 is fusing (ESTIMATOR_SENSOR_FUSION_STATUS,
id 514) and the EKF health (ESTIMATOR_STATUS), and raises the same operator
events (GPS lost / restored, position estimate lost) plus "fusion" events when
EKF2 starts or stops fusing a source.

Pure (no pymavlink import): messages are duck-typed, commands go through the
callables given to the constructor. Unit-tested in tests/python/test_gps_nav_monitor.py.
"""

MAV_CMD_SET_EKF_SOURCE_SET = 42007
MAV_AUTOPILOT_PX4 = 12
MAV_AUTOPILOT_INVALID = 8
MSG_ID_ESTIMATOR_SENSOR_FUSION_STATUS = 514
# ESTIMATOR_SENSOR_FUSION_SOURCE index -> row name
PX4_FUSION_KEYS = ("gps", "of", "ev", "agp", "baro", "rng", "mag")
PX4_FUSION_LABEL = {"gps": "GPS", "of": "optical flow", "ev": "vision", "rng": "rangefinder"}
SRC_GPS = 3
SRC_OPTFLOW = 5
SRC_EXTNAV = 6
ORIENT_DOWN = 25
EKF_POS_HORIZ_REL = 8
EKF_POS_HORIZ_ABS = 16
EKF_CONST_POS_MODE = 128
EKF_UNINITIALIZED = 1024
WATCH_PARAMS = ("EK3_SRC1_POSXY", "EK3_SRC1_VELXY", "EK3_SRC2_POSXY", "EK3_SRC2_VELXY",
                "GDN_ENABLE", "SCR_ENABLE", "FLOW_TYPE", "VISO_TYPE")


def ekf_position_ok(flags):
    if flags & EKF_UNINITIALIZED or flags & EKF_CONST_POS_MODE:
        return False
    return bool(flags & (EKF_POS_HORIZ_ABS | EKF_POS_HORIZ_REL))


def px4_estimator_flags_to_ekf(flags):
    """ESTIMATOR_STATUS flags -> EKF_STATUS_REPORT layout (bit 1024 is GPS glitch there, uninitialised here)."""
    low = int(flags) & 0x3FF
    return low | 32768 if int(flags) & 1024 else low


def parse_fusion_status(msg):
    """(sysid, compid, intended[9], active[9]) from an ESTIMATOR_SENSOR_FUSION_STATUS
    that pymavlink delivers as UNKNOWN_514 (raw MAVLink2 frame in .data)."""
    data = bytes(getattr(msg, "data", b"") or b"")
    if len(data) < 10 or data[0] != 0xFD:
        return None
    if (data[7] | (data[8] << 8) | (data[9] << 16)) != MSG_ID_ESTIMATOR_SENSOR_FUSION_STATUS:
        return None
    payload = data[10:10 + data[1]].ljust(54, b"\x00")
    return data[5], data[6], list(payload[36:45]), list(payload[45:54])


def _fusion_names(arr):
    return {PX4_FUSION_KEYS[i] for i in range(len(PX4_FUSION_KEYS)) if arr[i]}  # GPS/AGP are per-instance bitmasks: any instance counts


def _text(v):
    if isinstance(v, bytes):
        v = v.decode("utf-8", "ignore")
    return str(v).rstrip("\x00")


class NavMonitor:
    def __init__(self, target_system, send_set_source, request_param, auto_switch=True,
                 min_sats=6, lost_s=2.0, return_s=10.0, flow_quality_min=50, lua_fresh_s=5.0,
                 param_refresh_s=60.0, autopilot=None):
        self.target_system = target_system
        # MAV_AUTOPILOT of the vehicle when known (from the stream's first heartbeat).
        self.autopilot = autopilot
        self.fusion = None       # PX4: (intended set, active set, t)
        self.fusion_prev = None
        self.send_set_source = send_set_source
        self.request_param = request_param
        self.auto_switch = auto_switch
        self.min_sats = min_sats
        self.lost_s = lost_s
        self.return_s = return_s
        self.flow_quality_min = flow_quality_min
        self.lua_fresh_s = lua_fresh_s
        self.param_refresh_s = param_refresh_s
        self.params = {}
        self.params_requested_at = None
        self.gps = None          # (fix, sats, t)
        self.ekf = None          # (flags, t)
        self.flow = None         # (quality, t)
        self.rng = None          # (metres, t)
        self.lua = None          # (set, t)
        self.active_set = 1
        self.set_known = False
        self.pending = None      # {"set", "sent", "tries"}
        self.gps_state = None    # True / False once known
        self.gps_changed_at = None
        self.ekf_pos_ok = None
        self.retry_after = 0.0   # back-off after a refused / unacknowledged switch
        self.events = []

    # --- inputs ---------------------------------------------------------
    @property
    def px4(self):
        return self.autopilot == MAV_AUTOPILOT_PX4

    def handle(self, msg, now):
        t = msg.get_type()
        if t == f"UNKNOWN_{MSG_ID_ESTIMATOR_SENSOR_FUSION_STATUS}":
            fs = parse_fusion_status(msg)
            if fs is not None and fs[0] == self.target_system and fs[1] == 1:
                self.fusion = (_fusion_names(fs[2]), _fusion_names(fs[3]), now)
            return
        if hasattr(msg, "get_srcSystem") and msg.get_srcSystem() != self.target_system:
            return
        if t == "HEARTBEAT":
            ap = int(getattr(msg, "autopilot", MAV_AUTOPILOT_INVALID))
            comp = msg.get_srcComponent() if hasattr(msg, "get_srcComponent") else 1
            if self.autopilot is None and comp == 1 and ap != MAV_AUTOPILOT_INVALID:
                self.autopilot = ap
            return
        if t == "ESTIMATOR_STATUS" and self.px4:
            self.ekf = (px4_estimator_flags_to_ekf(msg.flags), now)
        elif t == "OPTICAL_FLOW_RAD" and self.px4:
            self.flow = (int(msg.quality), now)
        elif t == "GPS_RAW_INT":
            sats = int(msg.satellites_visible)
            self.gps = (int(msg.fix_type), None if sats == 255 else sats, now)
        elif t == "EKF_STATUS_REPORT":
            self.ekf = (int(msg.flags), now)
        elif t == "OPTICAL_FLOW":
            self.flow = (int(msg.quality), now)
        elif t == "DISTANCE_SENSOR":
            if int(msg.orientation) == ORIENT_DOWN:
                self.rng = (msg.current_distance / 100.0, now)
        elif t == "NAMED_VALUE_FLOAT":
            if _text(msg.name) == "GDN_SRC":
                self.lua = (int(round(msg.value)), now)
                self.active_set = self.lua[0]
                self.set_known = True
        elif t == "PARAM_VALUE":
            name = _text(msg.param_id).upper()
            if name in WATCH_PARAMS:
                self.params[name] = float(msg.param_value)
        elif t == "COMMAND_ACK":
            if int(msg.command) == MAV_CMD_SET_EKF_SOURCE_SET and self.pending:
                if int(msg.result) == 0:
                    if self.pending["why"] == "confirming after a restart":
                        self._event("source_confirmed", f"EKF source set {self.pending['set']} confirmed (GPS healthy)",
                                    set=self.pending["set"], severity="info")
                    else:
                        self._event("switched", f"EKF source set {self.pending['set']} active ({self.pending['why']})",
                                    set=self.pending["set"])
                    self.active_set = self.pending["set"]
                    self.set_known = True
                else:
                    self._event("switch_failed", f"Flight controller refused EKF source set {self.pending['set']} "
                                f"(MAV_RESULT {int(msg.result)})", set=self.pending["set"], severity="critical")
                    self.retry_after = now + 30.0
                self.pending = None
        elif t == "STATUSTEXT":
            text = _text(msg.text)
            if text.startswith("Using EKF Source Set "):
                try:
                    self.active_set = int(text.rsplit(" ", 1)[-1])
                    self.set_known = True
                except ValueError:
                    pass

    # --- derived state -------------------------------------------------
    def gps_usable(self, now):
        if self.gps is None or now - self.gps[2] > 3.0:
            return None
        fix, sats, _ = self.gps
        if fix < 3:
            return False
        if sats is not None and sats < self.min_sats:
            return False
        return True

    def lua_active(self, now):
        return self.lua is not None and now - self.lua[1] <= self.lua_fresh_s

    def set_kind(self, n):
        if self.px4:
            return None  # no source sets on PX4
        posxy = self.params.get(f"EK3_SRC{n}_POSXY")
        velxy = self.params.get(f"EK3_SRC{n}_VELXY")
        if posxy is None or velxy is None:
            return None
        if posxy == SRC_GPS or velxy == SRC_GPS:
            return "gps"
        if posxy == SRC_EXTNAV or velxy == SRC_EXTNAV:
            return "extnav"
        if velxy == SRC_OPTFLOW:
            return "optflow"
        return "none"

    def px4_fused(self, now):
        """(intended, active) source names when PX4 reported them recently, else None."""
        if self.fusion is None or now - self.fusion[2] > 5.0:
            return None
        return self.fusion[0], self.fusion[1]

    def nongps_ready(self, now):
        if self.px4:
            f = self.px4_fused(now)
            return None if f is None else bool(f[1] & {"of", "ev"})
        kind = self.set_kind(2)
        if kind == "optflow":
            flow_ok = self.flow is not None and now - self.flow[1] <= 2.0 and self.flow[0] >= self.flow_quality_min
            rng_ok = self.rng is not None and now - self.rng[1] <= 2.0
            return flow_ok and rng_ok
        if kind == "extnav":
            # VIO goes companion -> flight controller and is usually not visible
            # here; the EKF's own health is checked after the switch.
            return True
        return False

    def _event(self, event, message, severity="warning", **extra):
        self.events.append({"type": "nav_event", "event": event, "message": message, "severity": severity, **extra})

    def _command(self, target, why, now):
        self.pending = {"set": target, "sent": now, "tries": 1, "why": why}
        self.send_set_source(target)

    # --- periodic --------------------------------------------------------
    def _px4_tick(self, now):
        """PX4: report only. EKF2 fuses every source together; nothing is switched or sent."""
        if self.ekf is not None:
            ok = ekf_position_ok(self.ekf[0])
            if self.ekf_pos_ok is not None and ok != self.ekf_pos_ok:
                if ok:
                    self._event("ekf_position_ok", "Flight controller has a position estimate again", severity="info")
                else:
                    self._event("ekf_position_lost", "Flight controller lost its position estimate: PX4 position "
                                "modes fall back (Position -> Altitude; Hold/Mission/Offboard -> Return -> Land)",
                                severity="critical")
            self.ekf_pos_ok = ok
        fused = self.px4_fused(now)
        if fused is not None:
            active = fused[1]
            if self.fusion_prev is not None:
                for key in ("gps", "of", "ev"):
                    label = PX4_FUSION_LABEL[key]
                    if key in active and key not in self.fusion_prev:
                        self._event("fusion_started", f"EKF2 is fusing {label}", severity="info", source=key)
                    elif key not in active and key in self.fusion_prev:
                        self._event("fusion_stopped", f"EKF2 stopped fusing {label}",
                                    severity="warning", source=key)
            self.fusion_prev = set(active)
        gps = self.gps_usable(now)
        if gps is not None and gps != self.gps_state:
            first = self.gps_state is None
            self.gps_state = gps
            self.gps_changed_at = now
            if not gps:
                act = fused[1] if fused is not None else set()
                want = fused[0] if fused is not None else set()
                others = [PX4_FUSION_LABEL[k] for k in ("of", "ev") if k in act]
                if others:
                    self._event("gps_lost", "GPS lost; PX4 EKF2 continues on " + " and ".join(others)
                                + " (fused alongside GPS, nothing to switch)")
                elif want & {"of", "ev"}:
                    self._event("gps_lost", "GPS lost; EKF2 is set to use optical flow / vision but is not fusing "
                                "them now: expect the position failsafe (COM_POS_FS_EPH)", severity="critical")
                else:
                    self._event("gps_lost", "GPS lost and no non-GPS navigation is being fused: the vehicle cannot "
                                "hold position; PX4's position failsafe acts", severity="critical")
            elif not first:  # a good first reading is not a "restored" GPS
                self._event("gps_restored", "GPS usable again", severity="info")
        out, self.events = self.events, []
        return out

    def tick(self, now):
        """Advance the state machine; returns (and clears) the events raised."""
        if self.px4:
            return self._px4_tick(now)
        if self.params_requested_at is None or now - self.params_requested_at >= (
                self.param_refresh_s if all(p in self.params for p in WATCH_PARAMS[:4]) else 5.0):
            self.params_requested_at = now
            for name in WATCH_PARAMS:
                self.request_param(name)

        if self.pending and now - self.pending["sent"] > 1.5:
            if self.pending["tries"] >= 3:
                self._event("switch_failed", f"No acknowledgement for EKF source set {self.pending['set']}",
                            set=self.pending["set"], severity="critical")
                self.pending = None
                self.retry_after = now + 30.0
            else:
                self.pending["tries"] += 1
                self.pending["sent"] = now
                self.send_set_source(self.pending["set"])

        if self.ekf is not None:
            ok = ekf_position_ok(self.ekf[0])
            if self.ekf_pos_ok is not None and ok != self.ekf_pos_ok:
                if ok:
                    self._event("ekf_position_ok", "Flight controller has a position estimate again", severity="info")
                else:
                    self._event("ekf_position_lost", "Flight controller lost its position estimate: position-hold "
                                "modes are not available; the EKF failsafe (FS_EKF_ACTION) acts",
                                severity="critical")
            self.ekf_pos_ok = ok

        gps = self.gps_usable(now)
        if gps is not None and gps != self.gps_state:
            self.gps_state = gps
            self.gps_changed_at = now
            kind = self.set_kind(2)
            if not gps:
                if kind in ("optflow", "extnav"):
                    self._event("gps_lost", f"GPS lost; non-GPS navigation ({kind}) available in source set 2")
                else:
                    self._event("gps_lost", "GPS lost and no non-GPS navigation is configured: the vehicle cannot hold "
                                "position without GPS; the EKF failsafe lands it if the estimate is lost",
                                severity="critical")
            else:
                self._event("gps_restored", "GPS usable again", severity="info")

        lua = self.lua_active(now)
        can_switch = (self.auto_switch and not lua and self.pending is None and gps is not None
                      and now >= self.retry_after
                      and self.set_kind(1) == "gps" and self.set_kind(2) in ("optflow", "extnav"))
        if can_switch:
            held = now - (self.gps_changed_at or now)
            ready = self.nongps_ready(now)
            if not self.set_known and gps and held >= self.return_s:
                # GPSDN-MON: after a (re)start the active set is unknown (ArduPilot reports it
                # only when it changes). Assuming set 1 would leave a vehicle that is still on
                # the non-GPS set there for good. With GPS steady for RETURN_S, set 1 is what
                # this monitor would choose anyway, so it says so once; on a vehicle already
                # on set 1 that changes nothing.
                self._command(1, "confirming after a restart", now)
            elif self.active_set == 1 and not gps and held >= self.lost_s:
                if ready:
                    self._command(2, "GPS lost", now)
            elif self.active_set == 2 and gps:
                if held >= self.return_s or (not ready and held >= self.lost_s):
                    self._command(1, "GPS healthy", now)
        out, self.events = self.events, []
        return out

    def row_fields(self, now):
        if self.px4:
            fused = self.px4_fused(now)
            fields = {
                "navSourceSet": None,
                "navSourceAuthority": "px4_ekf2",
                "nonGpsReady": self.nongps_ready(now),
                "gpsHealthy": self.gps_usable(now),
            }
            if fused is not None:
                fields["fusedSources"] = sorted(fused[1])
            if self.ekf is not None:
                fields["ekfFlags"] = self.ekf[0]
                fields["ekfPositionOk"] = ekf_position_ok(self.ekf[0])
            if self.flow is not None and now - self.flow[1] <= 3.0:
                fields["flowQuality"] = self.flow[0]
            if self.rng is not None and now - self.rng[1] <= 3.0:
                fields["rangefinderM"] = self.rng[0]
            return fields
        fields = {
            "navSourceSet": self.active_set if (self.set_known or self.lua_active(now)) else None,
            "navSourceAuthority": "onboard_script" if self.lua_active(now) else (
                "gcs_monitor" if self.auto_switch else "none"),
            "nonGpsReady": self.nongps_ready(now) if self.set_kind(2) else None,
            "gpsHealthy": self.gps_usable(now),
        }
        if self.ekf is not None:
            fields["ekfFlags"] = self.ekf[0]
            fields["ekfPositionOk"] = ekf_position_ok(self.ekf[0])
        if self.flow is not None and now - self.flow[1] <= 3.0:
            fields["flowQuality"] = self.flow[0]
        if self.rng is not None and now - self.rng[1] <= 3.0:
            fields["rangefinderM"] = self.rng[0]
        return fields
