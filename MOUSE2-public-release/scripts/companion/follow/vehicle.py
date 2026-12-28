"""MAVLink link to an ArduCopter or PX4 multicopter (pymavlink, imported lazily).

The autopilot is detected from the vehicle's HEARTBEAT. On PX4 the
vehicle-specific sends (offboard instead of GUIDED, mode numbers, speed limit,
gimbal control) are delegated to vehicle_px4.Px4Ops; see that module.

Reads: HEARTBEAT (mode, armed), GLOBAL_POSITION_INT, ATTITUDE, DISTANCE_SENSOR
(downward), SYS_STATUS (battery), HOME_POSITION, GIMBAL_DEVICE_ATTITUDE_STATUS,
GIMBAL_MANAGER_INFORMATION, MOUNT_STATUS.
Sends: SET_POSITION_TARGET_GLOBAL_INT (position only + yaw), SET_MODE via
MAV_CMD_DO_SET_MODE, MAV_CMD_DO_CHANGE_SPEED, gimbal pointing
(MAV_CMD_DO_GIMBAL_MANAGER_PITCHYAW, or MAV_CMD_DO_MOUNT_CONTROL for a legacy
mount), and a 1 Hz HEARTBEAT. Message ids and ArduCopter mode numbers are
copied here (verified against ArduPilot 4.7 ArduCopter/mode.h and MAVLink
common.xml) so pure logic can be tested without pymavlink.
"""
from __future__ import annotations

import math
import os
import sys
import threading
import time
from typing import Optional

from .controller import VehicleState
from .perception import GimbalState, PoseSnapshot
from .vehicle_px4 import MAV_AUTOPILOT_PX4, Px4Ops, px4_mode_name

COPTER_MODES = {
    "STABILIZE": 0, "ACRO": 1, "ALT_HOLD": 2, "AUTO": 3, "GUIDED": 4, "LOITER": 5, "RTL": 6, "CIRCLE": 7,
    "LAND": 9, "DRIFT": 11, "SPORT": 13, "FLIP": 14, "AUTOTUNE": 15, "POSHOLD": 16, "BRAKE": 17, "THROW": 18,
    "AVOID_ADSB": 19, "GUIDED_NOGPS": 20, "SMART_RTL": 21, "FLOWHOLD": 22, "FOLLOW": 23, "ZIGZAG": 24,
    "SYSTEMID": 25, "AUTOROTATE": 26, "AUTO_RTL": 27, "TURTLE": 28,
}
COPTER_MODE_NAMES = {v: k for k, v in COPTER_MODES.items()}
# MAV_TYPE values that run ArduCopter
COPTER_TYPES = {2, 3, 4, 13, 14, 15, 29, 35}  # quad, coax, heli, hexa, octo, tri, dodeca, decarotor
MAV_AUTOPILOT_ARDUPILOTMEGA = 3
MAV_MODE_FLAG_SAFETY_ARMED = 128
MAV_MODE_FLAG_CUSTOM_MODE_ENABLED = 1
MAV_FRAME_GLOBAL_RELATIVE_ALT_INT = 6
MAV_SENSOR_ROTATION_PITCH_270 = 25  # facing down
GIMBAL_DEVICE_FLAGS_YAW_IN_EARTH_FRAME = 2048
GIMBAL_DEVICE_FLAGS_YAW_LOCK = 16

MAV_CMD_DO_SET_MODE = 176
MAV_CMD_DO_CHANGE_SPEED = 178
MAV_CMD_DO_MOUNT_CONTROL = 205
MAV_CMD_REQUEST_MESSAGE = 512
MAV_CMD_SET_MESSAGE_INTERVAL = 511
MAV_CMD_DO_GIMBAL_MANAGER_PITCHYAW = 1000
MAV_MOUNT_MODE_MAVLINK_TARGETING = 2

MSG_ATTITUDE = 30
MSG_GLOBAL_POSITION_INT = 33
MSG_DISTANCE_SENSOR = 132
MSG_HOME_POSITION = 242
MSG_GIMBAL_MANAGER_INFORMATION = 280
MSG_GIMBAL_DEVICE_ATTITUDE_STATUS = 285
MSG_SYS_STATUS = 1

# Type mask: position only, yaw used (ignore velocity, acceleration, yaw rate).
POS_ONLY_WITH_YAW = (1 << 3) | (1 << 4) | (1 << 5) | (1 << 6) | (1 << 7) | (1 << 8) | (1 << 11)
POS_ONLY_NO_YAW = POS_ONLY_WITH_YAW | (1 << 10)

LINK_ID_FOLLOW = 3  # signing stream for this program (mavlink_common uses 0-2)


def _import_mavutil():
    try:
        from pymavlink import mavutil  # noqa: WPS433 - lazy by design
    except ImportError as e:
        raise RuntimeError("pymavlink is required (pip install pymavlink)") from e
    return mavutil


def _mavlink_common():
    scripts_dir = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
    if scripts_dir not in sys.path:
        sys.path.insert(0, scripts_dir)
    import mavlink_common  # noqa: WPS433

    return mavlink_common


class VehicleLink:
    def __init__(self, connection: str, companion: bool, clock=time.monotonic, target_system: Optional[int] = None):
        self.clock = clock
        self.companion = companion
        mc = _mavlink_common()
        self.mavutil = _import_mavutil()
        self.mav = mc.open_mavlink(self.mavutil, mc.parse_connection(connection), link_id=LINK_ID_FOLLOW)
        # Companion: same system id as the vehicle (set after the first heartbeat),
        # onboard-computer component. Ground: a GCS id.
        self.mav.mav.srcSystem = 255
        self.mav.mav.srcComponent = 191 if companion else 190
        self.lock = threading.Lock()
        self.target_system = target_system
        self.target_component = 1
        self.hb_t: Optional[float] = None
        self.pos_t: Optional[float] = None
        self.mode = "UNKNOWN"
        self.custom_mode = -1
        self.armed = False
        self.autopilot = None
        self.vtype = None
        self.lat = self.lon = None
        self.rel_alt = None
        self.roll = self.pitch = self.yaw = 0.0
        self.att_t: Optional[float] = None
        self.rangefinder_m: Optional[float] = None
        self.rangefinder_t: Optional[float] = None
        self.rangefinder_range = (0.2, 40.0)
        self.battery_pct: Optional[float] = None
        self.home: Optional[tuple] = None
        self.gimbal: Optional[GimbalState] = None
        self.gimbal_kind = "none"  # none | v2 | mount
        self.gimbal_device_id = 0
        self.statustexts = []
        self.px4: Optional[Px4Ops] = None  # set when the vehicle is PX4
        self._stop = False
        self._last_hb_sent = 0.0
        self._rx = threading.Thread(target=self._loop, name="mavlink-rx", daemon=True)

    # ------------------------------------------------------------- receive

    def start(self, wait_s: float = 15.0) -> bool:
        self._rx.start()
        deadline = self.clock() + wait_s
        last_req = -1e9
        while self.clock() < deadline:
            if self.hb_t is not None:
                if self.lat is not None and self.home is not None:
                    return True
                # Stream rates are per link and may be zero on this one
                # (e.g. a second SERIAL port): ask for what we need.
                if self.clock() - last_req > 2.0:
                    self._request_streams()
                    last_req = self.clock()
            time.sleep(0.1)
        return self.hb_t is not None and self.lat is not None

    def _loop(self):
        while not self._stop:
            now = self.clock()
            if now - self._last_hb_sent >= 1.0:
                self._send_heartbeat()
                self._last_hb_sent = now
            try:
                msg = self.mav.recv_match(blocking=True, timeout=0.2)
            except Exception:  # noqa: BLE001 - a dropped link surfaces as heartbeat age
                time.sleep(0.2)
                continue
            if msg is None:
                continue
            self.handle(msg, self.clock())

    def handle(self, msg, now: float) -> None:
        t = msg.get_type()
        src = msg.get_srcSystem()
        if t == "HEARTBEAT":
            if msg.autopilot not in (MAV_AUTOPILOT_ARDUPILOTMEGA, MAV_AUTOPILOT_PX4) or msg.get_srcComponent() != 1:
                return  # a GCS, gimbal, camera or other component
            if self.autopilot is not None and msg.autopilot != self.autopilot:
                return
            if self.target_system is None:
                self.target_system = src
                if self.companion:
                    self.mav.mav.srcSystem = src
            if src != self.target_system:
                return
            with self.lock:
                self.hb_t = now
                self.autopilot = msg.autopilot
                self.vtype = msg.type
                self.custom_mode = msg.custom_mode
                if msg.autopilot == MAV_AUTOPILOT_PX4:
                    if self.px4 is None:
                        self.px4 = Px4Ops(self)
                    self.mode = px4_mode_name(msg.custom_mode)
                else:
                    self.mode = COPTER_MODE_NAMES.get(msg.custom_mode, f"MODE_{msg.custom_mode}")
                self.armed = bool(msg.base_mode & MAV_MODE_FLAG_SAFETY_ARMED)
            return
        if self.target_system is not None and src != self.target_system:
            return
        with self.lock:
            if t == "GLOBAL_POSITION_INT":
                if msg.lat == 0 and msg.lon == 0:
                    return
                self.lat, self.lon = msg.lat / 1e7, msg.lon / 1e7
                self.rel_alt = msg.relative_alt / 1000.0
                self.pos_t = now
                if self.att_t is None or now - self.att_t > 1.0:
                    self.yaw = math.radians((msg.hdg / 100.0) if msg.hdg != 65535 else 0.0)
            elif t == "ATTITUDE":
                self.roll, self.pitch, self.yaw = msg.roll, msg.pitch, msg.yaw
                self.att_t = now
            elif t == "DISTANCE_SENSOR":
                if msg.orientation == MAV_SENSOR_ROTATION_PITCH_270:
                    self.rangefinder_m = msg.current_distance / 100.0
                    self.rangefinder_range = (msg.min_distance / 100.0, msg.max_distance / 100.0)
                    self.rangefinder_t = now
            elif t == "SYS_STATUS":
                self.battery_pct = None if msg.battery_remaining < 0 else float(msg.battery_remaining)
            elif t == "HOME_POSITION":
                self.home = (msg.latitude / 1e7, msg.longitude / 1e7, msg.altitude / 1000.0)
            elif t == "GIMBAL_MANAGER_INFORMATION":
                self.gimbal_kind = "v2"
                self.gimbal_device_id = getattr(msg, "gimbal_device_id", 0) or 0
            elif t == "GIMBAL_DEVICE_ATTITUDE_STATUS":
                from .geo import quaternion_to_euler

                r, p, y = quaternion_to_euler(*msg.q)
                if all(math.isfinite(x) for x in (r, p, y)):
                    self.gimbal = GimbalState(r, p, y, bool(msg.flags & GIMBAL_DEVICE_FLAGS_YAW_IN_EARTH_FRAME), now)
                    if self.gimbal_kind == "none":
                        self.gimbal_kind = "v2"
            elif t == "MOUNT_STATUS":
                # pointing_a = pitch, pointing_b = roll, pointing_c = yaw (centidegrees, yaw body-relative)
                self.gimbal = GimbalState(math.radians(msg.pointing_b / 100.0), math.radians(msg.pointing_a / 100.0),
                                          math.radians(msg.pointing_c / 100.0), False, now)
                if self.gimbal_kind == "none":
                    self.gimbal_kind = "mount"
            elif t == "STATUSTEXT":
                self.statustexts = (self.statustexts + [msg.text])[-10:]
            elif t == "PARAM_VALUE" and self.px4 is not None:
                self.px4.handle_param(msg)

    def state(self) -> Optional[VehicleState]:
        now = self.clock()
        with self.lock:
            if self.hb_t is None or self.lat is None:
                return None
            if self.vtype not in COPTER_TYPES:
                return VehicleState(self.lat, self.lon, self.rel_alt or 0.0, self.yaw, self.armed, "NOT_A_COPTER",
                                    now - self.hb_t, now - (self.pos_t or now), self.battery_pct, self.roll, self.pitch)
            rf = self.rangefinder_m if (self.rangefinder_t and now - self.rangefinder_t < 1.0) else None
            return VehicleState(self.lat, self.lon, self.rel_alt or 0.0, self.yaw, self.armed, self.mode,
                                now - self.hb_t, now - (self.pos_t or now), self.battery_pct, self.roll, self.pitch,
                                height_agl=rf)

    def pose(self) -> Optional[PoseSnapshot]:
        now = self.clock()
        with self.lock:
            if self.lat is None:
                return None
            rf = self.rangefinder_m if (self.rangefinder_t and now - self.rangefinder_t < 1.0) else None
            return PoseSnapshot(self.lat, self.lon, self.rel_alt or 0.0, self.roll, self.pitch, self.yaw, rf)

    # ---------------------------------------------------------------- send

    def _send_heartbeat(self):
        m = self.mav.mav
        mtype = 18 if self.companion else 6  # MAV_TYPE_ONBOARD_CONTROLLER / MAV_TYPE_GCS
        try:
            m.heartbeat_send(mtype, 8, 0, 0, 4)  # MAV_AUTOPILOT_INVALID, state ACTIVE
        except Exception:  # noqa: BLE001
            pass

    def _cmd_long(self, command: int, *params: float):
        p = list(params) + [0.0] * (7 - len(params))
        self.mav.mav.command_long_send(self.target_system or 1, self.target_component, command, 0, *p[:7])

    def _request_streams(self):
        for msg_id, hz in ((MSG_GLOBAL_POSITION_INT, 10), (MSG_ATTITUDE, 20), (MSG_DISTANCE_SENSOR, 10),
                           (MSG_SYS_STATUS, 1), (MSG_GIMBAL_DEVICE_ATTITUDE_STATUS, 10)):
            self._cmd_long(MAV_CMD_SET_MESSAGE_INTERVAL, msg_id, 1e6 / hz)
        self._cmd_long(MAV_CMD_REQUEST_MESSAGE, MSG_HOME_POSITION)
        self._cmd_long(MAV_CMD_REQUEST_MESSAGE, MSG_GIMBAL_MANAGER_INFORMATION)

    def set_mode(self, name: str):
        if self.px4 is not None:
            return self.px4.set_mode(name)
        self._cmd_long(MAV_CMD_DO_SET_MODE, MAV_MODE_FLAG_CUSTOM_MODE_ENABLED, COPTER_MODES[name])

    def set_speed(self, speed: float):
        if self.px4 is not None:
            return self.px4.set_speed(speed)
        self._cmd_long(MAV_CMD_DO_CHANGE_SPEED, 1, speed, -1)

    def position_target(self, lat: float, lon: float, alt: float, yaw: Optional[float]):
        if self.px4 is not None:
            return self.px4.position_target(lat, lon, alt, yaw, POS_ONLY_WITH_YAW, POS_ONLY_NO_YAW)
        mask = POS_ONLY_WITH_YAW if yaw is not None else POS_ONLY_NO_YAW
        self.mav.mav.set_position_target_global_int_send(
            0, self.target_system or 1, self.target_component, MAV_FRAME_GLOBAL_RELATIVE_ALT_INT, mask,
            int(round(lat * 1e7)), int(round(lon * 1e7)), float(alt), 0, 0, 0, 0, 0, 0,
            float(yaw if yaw is not None else 0.0), 0.0)

    def point_gimbal(self, pitch_deg: float, yaw_deg: float):
        if self.px4 is not None and self.gimbal_kind == "v2":
            return self.px4.point_gimbal(pitch_deg, yaw_deg)
        if self.gimbal_kind == "v2":
            # flags 0: yaw relative to the vehicle heading ("follow"); device id 0 = primary
            self._cmd_long(MAV_CMD_DO_GIMBAL_MANAGER_PITCHYAW, pitch_deg, yaw_deg, float("nan"), float("nan"), 0, 0,
                           self.gimbal_device_id)
        elif self.gimbal_kind == "mount":
            self._cmd_long(MAV_CMD_DO_MOUNT_CONTROL, pitch_deg, 0, yaw_deg, 0, 0, 0, MAV_MOUNT_MODE_MAVLINK_TARGETING)

    def close(self):
        self._stop = True
        try:
            self._rx.join(timeout=1.0)
        except RuntimeError:
            pass
        try:
            self.mav.close()
        except Exception:  # noqa: BLE001
            pass
