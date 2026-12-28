"""PX4 multicopter support for the follow program (offboard position setpoints).

vehicle.py talks to ArduCopter (GUIDED). On a PX4 vehicle (HEARTBEAT autopilot
12) the same VehicleLink delegates the vehicle-specific parts here, so the
controller (controller.py) runs unchanged. Everything below was checked against
PX4 v1.18.0 source:

Why offboard and not PX4 Follow Target mode
  Follow Target (AUTO_FOLLOW_TARGET, FOLLOW_TARGET message) runs its own target
  filter and orbit/velocity trajectory inside the flight controller
  (flight_mode_manager/tasks/AutoFollowTarget/FlightTaskAutoFollowTarget.cpp,
  FLW_TGT_DST/HT/FA/MAX_VEL): the vehicle position is computed on board from
  the reported target, so this program could not guarantee that the vehicle
  stays inside the leash or out of a zone. Offboard with position-only
  setpoints flies straight to a point this program has already checked.

Offboard rules applied (commander/HealthAndArmingChecks/checks/offboardCheck.cpp,
mavlink/mavlink_receiver.cpp, mc_pos_control):
  * Offboard can only be entered while setpoints are arriving: the switch is
    requested only after a setpoint has been sent, and setpoints are sent at
    the control rate (default 5 Hz; PX4's offboard-loss timeout COM_OF_LOSS_T
    defaults to 1 s).
  * Setpoints are SET_POSITION_TARGET_GLOBAL_INT, position only (+ yaw), in
    MAV_FRAME_GLOBAL_INT with AMSL altitude = home AMSL + relative altitude.
    MAV_FRAME_GLOBAL_RELATIVE_ALT_INT is NOT used: PX4 v1.18 computes its local
    z as home.alt - alt - ref_alt, which is only right when home and the EKF
    origin are at the same height (mavlink_receiver.cpp
    handle_message_set_position_target_global_int).
  * Setpoints are only forwarded when MAV_FWDEXTSP = 1 (mavlink_params.yaml).
  * In offboard, a position-only setpoint goes straight to the position
    controller (no trajectory smoothing): speed = MPC_XY_P x distance, capped
    only by MPC_XY_VEL_MAX. MAV_CMD_DO_CHANGE_SPEED does not apply. The speed
    limit is therefore enforced by keeping the setpoint at most
    max_speed / MPC_XY_P metres from the vehicle (carrot_s below).
  * If setpoints stop (this program or its link died), PX4 keeps the last
    setpoint for COM_OF_LOSS_T, then runs COM_OBL_RC_ACT (failsafe/failsafe.cpp
    fromOffboardLossActParam). Following is refused unless that action is Hold
    (5), Land (4) or Return (3): Position/Altitude/Stabilized depend on a pilot
    being on the sticks, and Terminate/Disarm drop the vehicle.
  * PX4 cannot hold position in offboard without a setpoint stream, so when
    following ends while the vehicle is still in offboard, it is switched to
    Hold (AUTO_LOITER), the equivalent of ArduCopter staying in GUIDED.
  * Gimbal: PX4's gimbal manager accepts DO_GIMBAL_MANAGER_PITCHYAW only from
    the primary controller (gimbal/input_mavlink.cpp), so control is claimed
    with DO_GIMBAL_MANAGER_CONFIGURE first and released at the end.

Mode names: the controller speaks ArduCopter names; on PX4 they mean
GUIDED = Offboard, LOITER = Hold, POSHOLD = Position, ALT_HOLD = Altitude,
RTL = Return, LAND = Land, AUTO = Mission.
"""
from __future__ import annotations

import math
from typing import Dict, Optional, Tuple

MAV_AUTOPILOT_PX4 = 12
MAV_FRAME_GLOBAL_INT = 5
MAV_CMD_DO_SET_MODE = 176
MAV_CMD_DO_GIMBAL_MANAGER_PITCHYAW = 1000
MAV_CMD_DO_GIMBAL_MANAGER_CONFIGURE = 1001
MAV_MODE_FLAG_CUSTOM_MODE_ENABLED = 1

# px4_custom_mode.h
MAIN_MANUAL, MAIN_ALTCTL, MAIN_POSCTL, MAIN_AUTO, MAIN_ACRO, MAIN_OFFBOARD, MAIN_STABILIZED = 1, 2, 3, 4, 5, 6, 7
MAIN_RATTITUDE, MAIN_SIMPLE, MAIN_TERMINATION, MAIN_ALTITUDE_CRUISE = 8, 9, 10, 11
AUTO_READY, AUTO_TAKEOFF, AUTO_LOITER, AUTO_MISSION, AUTO_RTL, AUTO_LAND = 1, 2, 3, 4, 5, 6
AUTO_FOLLOW_TARGET, AUTO_PRECLAND, AUTO_VTOL_TAKEOFF = 8, 9, 10

# (main, sub) -> the controller's (ArduCopter) mode name
_PX4_TO_COPTER: Dict[Tuple[int, int], str] = {
    (MAIN_OFFBOARD, 0): "GUIDED",
    (MAIN_AUTO, AUTO_LOITER): "LOITER",
    (MAIN_POSCTL, 0): "POSHOLD",
    (MAIN_POSCTL, 2): "POSHOLD",  # Position Slow
    (MAIN_POSCTL, 1): "ORBIT",
    (MAIN_ALTCTL, 0): "ALT_HOLD",
    (MAIN_AUTO, AUTO_RTL): "RTL",
    (MAIN_AUTO, AUTO_LAND): "LAND",
    (MAIN_AUTO, AUTO_PRECLAND): "LAND",
    (MAIN_AUTO, AUTO_MISSION): "AUTO",
    (MAIN_AUTO, AUTO_TAKEOFF): "TAKEOFF",
    (MAIN_AUTO, AUTO_READY): "AUTO_READY",
    (MAIN_AUTO, AUTO_FOLLOW_TARGET): "FOLLOW",
    (MAIN_MANUAL, 0): "MANUAL",
    (MAIN_STABILIZED, 0): "STABILIZE",
    (MAIN_ACRO, 0): "ACRO",
    (MAIN_TERMINATION, 0): "TERMINATION",
}
# The controller's mode requests -> PX4 (main, sub).
_COPTER_TO_PX4: Dict[str, Tuple[int, int]] = {
    "GUIDED": (MAIN_OFFBOARD, 0),
    "LOITER": (MAIN_AUTO, AUTO_LOITER),
    "BRAKE": (MAIN_AUTO, AUTO_LOITER),
    "RTL": (MAIN_AUTO, AUTO_RTL),
    "LAND": (MAIN_AUTO, AUTO_LAND),
}

# COM_OBL_RC_ACT values (commander_params.yaml) this program accepts.
OFFBOARD_LOSS_ACTIONS_OK = {3: "Return", 4: "Land", 5: "Hold"}
OFFBOARD_LOSS_ACTION_NAMES = {0: "Position mode", 1: "Altitude mode", 2: "Stabilized", 3: "Return", 4: "Land",
                              5: "Hold", 6: "Terminate", 7: "Disarm"}
PREFLIGHT_PARAMS = ("COM_OBL_RC_ACT", "COM_OF_LOSS_T", "MAV_FWDEXTSP", "MPC_XY_P", "MPC_XY_VEL_MAX")
DEFAULT_MPC_XY_P = 0.95  # mc_pos_control_params default


def px4_mode_name(custom_mode: int) -> str:
    main = (int(custom_mode) >> 16) & 0xFF
    sub = (int(custom_mode) >> 24) & 0xFF
    name = _PX4_TO_COPTER.get((main, sub))
    if name is None and main != MAIN_AUTO:
        name = _PX4_TO_COPTER.get((main, 0))
    return name or f"PX4_{main}_{sub}"


def px4_mode_request(name: str) -> Optional[Tuple[int, int]]:
    return _COPTER_TO_PX4.get(name)


def decode_param(value: float, param_type: int) -> float:
    """PX4 sends integer parameters byte-wise in the float field."""
    import struct

    if 1 <= int(param_type) <= 6:
        return float(struct.unpack("<i", struct.pack("<f", float(value)))[0])
    return float(value)


def preflight_check(params: Dict[str, float]) -> Tuple[Optional[str], float]:
    """(refusal or None, carrot seconds) from the PX4 parameters read at start."""
    act = params.get("COM_OBL_RC_ACT")
    if act is None:
        return "could not read COM_OBL_RC_ACT (offboard-loss action) from the vehicle", 1.0
    if int(act) not in OFFBOARD_LOSS_ACTIONS_OK:
        name = OFFBOARD_LOSS_ACTION_NAMES.get(int(act), str(int(act)))
        return (f"COM_OBL_RC_ACT = {int(act)} ({name}): if this program or its link stops, PX4 would not hold "
                "position on its own. Set COM_OBL_RC_ACT to 5 (Hold), 4 (Land) or 3 (Return) to follow on PX4"), 1.0
    fwd = params.get("MAV_FWDEXTSP")
    if fwd is not None and int(fwd) != 1:
        return "MAV_FWDEXTSP = 0: PX4 ignores offboard setpoints", 1.0
    gain = params.get("MPC_XY_P") or DEFAULT_MPC_XY_P
    if not (gain > 0 and math.isfinite(gain)):
        gain = DEFAULT_MPC_XY_P
    return None, 1.0 / gain


class Px4PreflightError(RuntimeError):
    """Follow refused by a PX4 setting; `fix` says how the operator may fix it (or None)."""

    def __init__(self, message: str, fix: Optional[dict] = None):
        super().__init__(message)
        self.fix = fix


# Owner decision 2026-12-08: when follow is refused because of COM_OBL_RC_ACT,
# offer one click that sets it to Hold. PX4 v1.18 commander_params.yaml
# (COM_OBL_RC_ACT values: "5: Hold mode") and failsafe.h
# (offboard_loss_failsafe_mode::Hold_mode = 5).
OFFBOARD_LOSS_HOLD = 5
MAV_PARAM_TYPE_INT32 = 6
MAV_MODE_FLAG_SAFETY_ARMED = 128


def offboard_loss_fix(params: Dict[str, float]) -> Optional[dict]:
    """What the Tracking panel shows when COM_OBL_RC_ACT is the refusal, else None."""
    act = params.get("COM_OBL_RC_ACT")
    if act is None or int(act) in OFFBOARD_LOSS_ACTIONS_OK:
        return None
    return {"param": "COM_OBL_RC_ACT", "current": int(act),
            "currentName": OFFBOARD_LOSS_ACTION_NAMES.get(int(act), str(int(act))),
            "fixValue": OFFBOARD_LOSS_HOLD, "fixName": "Hold"}


def encode_int_param(value: int) -> float:
    """PX4 takes an INT32 PARAM_SET value byte-wise in the float field."""
    import struct

    return struct.unpack("<f", struct.pack("<i", int(value)))[0]


def set_offboard_loss_hold(mav, clock, timeout_s: float = 8.0) -> dict:
    """Set COM_OBL_RC_ACT to Hold (5) on a disarmed PX4 vehicle and read it back.

    `mav` is a pymavlink connection that has seen the vehicle's heartbeat
    (target_system set). Refuses unless the newest autopilot heartbeat is from
    PX4 and says disarmed. The value is written only when it is not already
    Hold, then requested again with PARAM_REQUEST_READ and compared.
    """
    deadline = clock() + timeout_s
    hb = None
    while clock() < deadline:
        msg = mav.recv_match(type="HEARTBEAT", blocking=True, timeout=0.5)
        if msg is None:
            continue
        if msg.get_srcSystem() == mav.target_system and int(getattr(msg, "autopilot", 8)) != 8:
            hb = msg
            break
    if hb is None:
        return {"success": False, "error": "no heartbeat from the vehicle"}
    if int(hb.autopilot) != MAV_AUTOPILOT_PX4:
        return {"success": False, "error": "not a PX4 vehicle"}
    if int(hb.base_mode) & MAV_MODE_FLAG_SAFETY_ARMED:
        return {"success": False, "error": "vehicle is armed: COM_OBL_RC_ACT is only changed while disarmed"}

    def read(name: str) -> Optional[float]:
        mav.mav.param_request_read_send(mav.target_system, mav.target_component, name.encode(), -1)
        t_end = min(deadline, clock() + 3.0)
        while clock() < t_end:
            m = mav.recv_match(type="PARAM_VALUE", blocking=True, timeout=0.5)
            if m is None:
                continue
            pid = m.param_id.decode("utf-8", "ignore") if isinstance(m.param_id, (bytes, bytearray)) else str(m.param_id)
            if pid.rstrip("\x00").upper() == name:
                return decode_param(m.param_value, int(getattr(m, "param_type", MAV_PARAM_TYPE_INT32)))
        return None

    before = read("COM_OBL_RC_ACT")
    if before is None:
        return {"success": False, "error": "could not read COM_OBL_RC_ACT"}
    if int(before) != OFFBOARD_LOSS_HOLD:
        mav.mav.param_set_send(mav.target_system, mav.target_component, b"COM_OBL_RC_ACT",
                               encode_int_param(OFFBOARD_LOSS_HOLD), MAV_PARAM_TYPE_INT32)
    after = read("COM_OBL_RC_ACT")
    if after is None:
        return {"success": False, "error": "no read-back of COM_OBL_RC_ACT", "previous": int(before)}
    ok = int(after) == OFFBOARD_LOSS_HOLD
    out = {"success": ok, "previous": int(before), "value": int(after),
           "valueName": OFFBOARD_LOSS_ACTION_NAMES.get(int(after), str(int(after))), "changed": int(before) != int(after)}
    if not ok:
        out["error"] = f"read back COM_OBL_RC_ACT = {int(after)}, not {OFFBOARD_LOSS_HOLD} (Hold)"
    return out


class Px4Ops:
    """The PX4-specific sends of a VehicleLink (which owns the socket and state)."""

    def __init__(self, link):
        self.link = link
        self.params: Dict[str, float] = {}
        self.want_offboard_until: Optional[float] = None
        self.gimbal_claimed_at: Optional[float] = None
        self.max_speed: Optional[float] = None
        self.mode_requested: Optional[str] = None  # last non-offboard mode this program asked for

    # -------------------------------------------------------------- params

    def handle_param(self, msg) -> None:
        name = msg.param_id
        if isinstance(name, bytes):
            name = name.decode("utf-8", "ignore")
        name = str(name).rstrip("\x00").upper()
        if name in PREFLIGHT_PARAMS:
            self.params[name] = decode_param(msg.param_value, int(getattr(msg, "param_type", 9)))

    def request_params(self) -> None:
        link = self.link
        for name in PREFLIGHT_PARAMS:
            link.mav.mav.param_request_read_send(link.target_system or 1, link.target_component, name.encode(), -1)

    def preflight(self, wait_s: float = 6.0):
        """Read the offboard parameters (retrying) and return (refusal or None, carrot_s)."""
        import time

        deadline = time.monotonic() + wait_s
        while time.monotonic() < deadline and "COM_OBL_RC_ACT" not in self.params:
            self.request_params()
            time.sleep(1.0)
        return preflight_check(self.params)

    # --------------------------------------------------------------- sends

    def set_mode(self, name: str) -> None:
        link = self.link
        if name == "GUIDED":
            # Offboard needs setpoints already arriving: requested from position_target().
            self.want_offboard_until = link.clock() + 3.0
            return
        req = px4_mode_request(name)
        if req is None:
            raise ValueError(f"mode {name} has no PX4 equivalent here")
        self.want_offboard_until = None
        self.mode_requested = name
        link._cmd_long(MAV_CMD_DO_SET_MODE, MAV_MODE_FLAG_CUSTOM_MODE_ENABLED, req[0], req[1])

    def set_speed(self, speed: float) -> None:
        # DO_CHANGE_SPEED does not limit offboard position control; the carrot does (see module doc).
        self.max_speed = speed

    def position_target(self, lat: float, lon: float, alt_rel: float, yaw: Optional[float], mask_with_yaw: int,
                        mask_no_yaw: int) -> None:
        link = self.link
        home = link.home
        if home is None:
            return  # no home altitude: nothing safe to send (PX4 rejects offboard without a stream -> no engage)
        mask = mask_with_yaw if yaw is not None else mask_no_yaw
        link.mav.mav.set_position_target_global_int_send(
            0, link.target_system or 1, link.target_component, MAV_FRAME_GLOBAL_INT, mask,
            int(round(lat * 1e7)), int(round(lon * 1e7)), float(home[2] + alt_rel), 0, 0, 0, 0, 0, 0,
            float(yaw if yaw is not None else 0.0), 0.0)
        now = link.clock()
        if self.want_offboard_until is not None:
            if link.mode == "GUIDED" or now > self.want_offboard_until:
                self.want_offboard_until = None  # entered, or refused (the controller reports guided_refused)
            else:
                link._cmd_long(MAV_CMD_DO_SET_MODE, MAV_MODE_FLAG_CUSTOM_MODE_ENABLED, MAIN_OFFBOARD, 0)

    def point_gimbal(self, pitch_deg: float, yaw_deg: float) -> None:
        link = self.link
        now = link.clock()
        if self.gimbal_claimed_at is None or now - self.gimbal_claimed_at > 10.0:
            # primary control = this program (its own system / component id)
            link._cmd_long(MAV_CMD_DO_GIMBAL_MANAGER_CONFIGURE, link.mav.mav.srcSystem, link.mav.mav.srcComponent,
                           -1, -1, 0, 0, link.gimbal_device_id)
            self.gimbal_claimed_at = now
        link._cmd_long(MAV_CMD_DO_GIMBAL_MANAGER_PITCHYAW, pitch_deg, yaw_deg, float("nan"), float("nan"), 0, 0,
                       link.gimbal_device_id)

    def release(self) -> None:
        """End of following: Hold if still in offboard (PX4 cannot hold there without a stream)."""
        link = self.link
        self.want_offboard_until = None
        # Not when this program has just commanded RTL / LAND / LOITER (the
        # heartbeat may still say offboard): that request stands.
        if link.mode == "GUIDED" and self.mode_requested is None:
            link._cmd_long(MAV_CMD_DO_SET_MODE, MAV_MODE_FLAG_CUSTOM_MODE_ENABLED, MAIN_AUTO, AUTO_LOITER)
        if self.gimbal_claimed_at is not None:
            link._cmd_long(MAV_CMD_DO_GIMBAL_MANAGER_CONFIGURE, -3, -3, -1, -1, 0, 0, link.gimbal_device_id)
            self.gimbal_claimed_at = None
        self.mode_requested = None
