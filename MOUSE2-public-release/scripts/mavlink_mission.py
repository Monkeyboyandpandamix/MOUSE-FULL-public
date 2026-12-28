#!/usr/bin/env python3
import argparse
import json
import sys
import time
from types import SimpleNamespace
from typing import Dict, List, Tuple, Any

from mavlink_common import (
    MAV_AUTOPILOT_ARDUPILOTMEGA,
    MAV_AUTOPILOT_PX4,
    MAV_FRAME_MISSION,
    MAV_MISSION_RESULT_NAMES,
    deg_to_e7,
    finite,
    max_mission_alt_m,
    parse_connection,
    validate_lat_lng,
)

MAX_MISSION_ITEMS = 1000
MAV_CMD_DO_SET_ROI_LOCATION = 195  # common.xml

# MAV_CMDs that must never be embedded in an uploaded mission via
# custom_command: they terminate flight, change parameters/firmware state,
# arm/disarm or reboot the autopilot (AUD-SAF-004).
FORBIDDEN_MISSION_COMMANDS = {
    185,  # MAV_CMD_DO_FLIGHTTERMINATION
    180,  # MAV_CMD_DO_SET_PARAMETER
    241,  # MAV_CMD_PREFLIGHT_CALIBRATION
    245,  # MAV_CMD_PREFLIGHT_STORAGE
    246,  # MAV_CMD_PREFLIGHT_REBOOT_SHUTDOWN
    400,  # MAV_CMD_COMPONENT_ARM_DISARM
    42650,  # MAV_CMD_FIXED_MAG_CAL (ArduPilot)
}


def require_mavutil():
    try:
        from pymavlink import mavutil
        return mavutil
    except Exception as e:
        print(json.dumps({"success": False, "error": "pymavlink not available", "details": str(e)}))
        sys.exit(2)


def connect_mav(mavutil, conn: str, timeout: float):
    conn_str = parse_connection(conn)
    if not conn_str:
        raise RuntimeError("Connection string required")
    from mavlink_common import no_heartbeat_message, open_mavlink
    mav = open_mavlink(mavutil, conn_str)
    hb = mav.wait_heartbeat(timeout=timeout)
    if hb is None:
        raise RuntimeError(no_heartbeat_message())
    mav.mouse_autopilot = int(getattr(hb, "autopilot", 0))
    return mav


def frame_from_params(mavutil, params: Dict[str, Any]) -> int:
    frame = str(params.get("frame") or params.get("altitudeFrame") or "relative").lower()
    if frame in {"amsl", "global"}:
        return int(getattr(mavutil.mavlink, "MAV_FRAME_GLOBAL", 0))
    if frame in {"terrain", "terrain_follow", "terrain-follow"}:
        return int(getattr(mavutil.mavlink, "MAV_FRAME_GLOBAL_TERRAIN_ALT", 10))
    return int(getattr(mavutil.mavlink, "MAV_FRAME_GLOBAL_RELATIVE_ALT", 3))


def _num(params: Dict, key: str, default: float) -> float:
    """A numeric action parameter. Missing means the default; anything that is
    present must be a real finite number (a cleared field in the planner arrives
    as null, which used to crash the upload with a bare TypeError)."""
    if key not in params:
        return float(default)
    v = params[key]
    if isinstance(v, bool) or not isinstance(v, (int, float, str)):
        raise ValueError(f"{key} must be a number")
    if isinstance(v, str) and not v.strip():
        raise ValueError(f"{key} must be a number")
    return finite(v, key)


def action_to_command(mavutil, action: str, params: Dict) -> Tuple[int, List[float]]:
    a = (action or "flythrough").lower()
    if a in {"flythrough", "waypoint"}:
        return mavutil.mavlink.MAV_CMD_NAV_WAYPOINT, [0, 0, 0, 0, 0, 0, 0]
    if a == "spline_waypoint":
        return mavutil.mavlink.MAV_CMD_NAV_SPLINE_WAYPOINT, [0, 0, 0, 0, 0, 0, 0]
    if a == "rtl":
        return mavutil.mavlink.MAV_CMD_NAV_RETURN_TO_LAUNCH, [0, 0, 0, 0, 0, 0, 0]
    if a == "land":
        return mavutil.mavlink.MAV_CMD_NAV_LAND, [0, 0, 0, 0, 0, 0, 0]
    if a == "takeoff":
        pitch = _num(params, "pitch", 0)
        yaw = _num(params, "yaw", 0)
        return mavutil.mavlink.MAV_CMD_NAV_TAKEOFF, [pitch, 0, 0, yaw, 0, 0, 0]
    if a == "hover":
        hold = _num(params, "hoverTime", 5)
        return mavutil.mavlink.MAV_CMD_NAV_LOITER_TIME, [hold, 0, 0, 0, 0, 0, 0]
    if a in {"alert", "notify"}:
        # Alert on arrival: a real waypoint with 0 s hold. Previously this was a
        # CONDITION_DELAY, which has no position, so the vehicle never flew there.
        return mavutil.mavlink.MAV_CMD_NAV_WAYPOINT, [0, 0, 0, 0, 0, 0, 0]
    if a == "patrol":
        radius = _num(params, "patrolRadius", 20)
        turns = _num(params, "turns", 2)
        # MAV_CMD_NAV_LOITER_TURNS: param1 turns, param2 heading-required,
        # param3 radius (negative = counter-clockwise in ArduPilot). The radius
        # used to go in param2, where the autopilot ignored it.
        return mavutil.mavlink.MAV_CMD_NAV_LOITER_TURNS, [turns, 0, radius, 0, 0, 0, 0]
    if a == "loiter_turns":
        turns = _num(params, "turns", 1)
        radius = _num(params, "radius", 20)
        return mavutil.mavlink.MAV_CMD_NAV_LOITER_TURNS, [turns, 0, radius, 0, 0, 0, 0]
    if a == "do_set_servo":
        ch = _num(params, "servoChannel", 9)
        pwm = _num(params, "servoPwm", 1700)
        return mavutil.mavlink.MAV_CMD_DO_SET_SERVO, [ch, pwm, 0, 0, 0, 0, 0]
    if a == "open_gripper":
        ch = _num(params, "servoChannel", 9)
        pwm = _num(params, "servoPwm", 2000)
        return mavutil.mavlink.MAV_CMD_DO_SET_SERVO, [ch, pwm, 0, 0, 0, 0, 0]
    if a == "do_set_roi":
        roi_lat = _num(params, "roiLat", 0)
        roi_lng = _num(params, "roiLng", 0)
        roi_alt = _num(params, "roiAlt", 0)
        return mavutil.mavlink.MAV_CMD_DO_SET_ROI, [0, 0, 0, 0, roi_lat, roi_lng, roi_alt]
    if a == "do_change_speed":
        spd = _num(params, "speedMps", 5)
        return mavutil.mavlink.MAV_CMD_DO_CHANGE_SPEED, [1, spd, -1, 0, 0, 0, 0]
    if a == "do_set_cam_trig_dist":
        dist = _num(params, "distanceM", 20)
        return mavutil.mavlink.MAV_CMD_DO_SET_CAM_TRIGG_DIST, [dist, 0, 0, 0, 0, 0, 0]
    if a == "do_mount_control":
        pitch = _num(params, "pitchDeg", 0)
        roll = _num(params, "rollDeg", 0)
        yaw = _num(params, "yawDeg", 0)
        return mavutil.mavlink.MAV_CMD_DO_MOUNT_CONTROL, [pitch, roll, yaw, 0, 0, 0, 0]
    if a == "do_set_home":
        use_current = _num(params, "useCurrent", 1)
        lat = _num(params, "homeLat", 0)
        lng = _num(params, "homeLng", 0)
        alt = _num(params, "homeAlt", 0)
        return mavutil.mavlink.MAV_CMD_DO_SET_HOME, [use_current, 0, 0, 0, lat, lng, alt]
    if a == "do_jump":
        seq = _num(params, "targetSeq", 1)
        repeat = _num(params, "repeatCount", 1)
        return mavutil.mavlink.MAV_CMD_DO_JUMP, [seq, repeat, 0, 0, 0, 0, 0]
    if a == "condition_delay":
        sec = _num(params, "delaySec", 5)
        return mavutil.mavlink.MAV_CMD_CONDITION_DELAY, [sec, 0, 0, 0, 0, 0, 0]
    if a == "condition_yaw":
        yaw = _num(params, "yawDeg", 90)
        speed = _num(params, "yawSpeedDegS", 30)
        direction = _num(params, "direction", 1)
        relative = _num(params, "relative", 0)
        return mavutil.mavlink.MAV_CMD_CONDITION_YAW, [yaw, speed, direction, relative, 0, 0, 0]
    if a == "condition_distance":
        dist = _num(params, "distanceM", 20)
        return mavutil.mavlink.MAV_CMD_CONDITION_DISTANCE, [dist, 0, 0, 0, 0, 0, 0]
    if a == "condition_change_alt":
        rate = _num(params, "rateMps", 1)
        alt = _num(params, "targetAltM", 20)
        # param4 is unused by CONDITION_CHANGE_ALT; the altitude frame is the
        # item's frame. The planner sends frame: "relative", which used to be
        # read here as a number and refuse every such mission.
        return mavutil.mavlink.MAV_CMD_CONDITION_CHANGE_ALT, [rate, 0, 0, 0, 0, 0, alt]
    if a == "custom_command":
        cmd_f = _num(params, "command", mavutil.mavlink.MAV_CMD_NAV_WAYPOINT)
        if cmd_f != int(cmd_f):
            raise ValueError(f"custom_command id {cmd_f} must be a whole number")
        cmd = int(cmd_f)
        if cmd < 0 or cmd > 65535:
            raise ValueError(f"custom_command id {cmd} out of range")
        if cmd in FORBIDDEN_MISSION_COMMANDS:
            raise ValueError(f"custom_command {cmd} is not allowed in a mission")
        plist = [
            _num(params, "param1", 0),
            _num(params, "param2", 0),
            _num(params, "param3", 0),
            _num(params, "param4", 0),
            _num(params, "param5", 0),
            _num(params, "param6", 0),
            _num(params, "param7", 0),
        ]
        return cmd, plist
    raise ValueError(f"unknown mission action '{action}'")


# Actions whose x/y/z come from the waypoint itself (NAV commands with a position).
POSITIONED_ACTIONS = {
    "flythrough", "waypoint", "spline_waypoint", "land", "takeoff", "hover",
    "alert", "notify", "patrol", "loiter_turns",
}


MAX_JUMP_REPEAT = 1000


def _whole(v: float) -> bool:
    return v == int(v)


def check_action_ranges(action: str, p: List[float], idx: int, count: int, label: str) -> None:
    """Refuse parameter values the autopilot would misread or that make no sense.

    `p` is the MAVLink param1..7 list from action_to_command; `idx` is this
    item's 0-based position among `count` planner waypoints.
    """
    if action == "hover" and p[0] < 0:
        raise ValueError(f"{label} hover time must be 0 s or more")
    if action in {"patrol", "loiter_turns"}:
        if p[0] <= 0:
            raise ValueError(f"{label} needs at least one loiter turn")
        if p[2] <= 0:
            raise ValueError(f"{label} loiter radius must be greater than 0 m")
    if action in {"do_set_servo", "open_gripper"}:
        if not (_whole(p[0]) and 1 <= p[0] <= 32):
            raise ValueError(f"{label} servo channel must be a whole number 1-32")
        if not (_whole(p[1]) and 500 <= p[1] <= 2500):
            raise ValueError(f"{label} servo PWM must be a whole number 500-2500 us")
    if action == "do_change_speed" and not 0 < p[1] <= 100:
        raise ValueError(f"{label} speed must be above 0 and at most 100 m/s")
    if action in {"do_set_cam_trig_dist", "condition_distance"} and p[0] < 0:
        raise ValueError(f"{label} distance must be 0 m or more")
    if action == "condition_delay" and p[0] < 0:
        raise ValueError(f"{label} delay must be 0 s or more")
    if action == "do_jump":
        target, repeat = p[0], p[1]
        if not (_whole(target) and 1 <= target <= count):
            raise ValueError(f"{label} jump target must be a waypoint number from 1 to {count}")
        if int(target) == idx + 1:
            raise ValueError(f"{label} cannot jump to itself")
        # ArduPilot repeats a negative count forever.
        if not (_whole(repeat) and 0 <= repeat <= MAX_JUMP_REPEAT):
            raise ValueError(f"{label} jump repeat count must be a whole number 0-{MAX_JUMP_REPEAT}")


def build_mission_items(mavutil, waypoints: List[Dict[str, Any]], ardupilot: bool,
                        px4: bool = False) -> List[Dict[str, Any]]:
    """Validate the UI waypoint list and convert it to MISSION_ITEM_INT fields.

    Raises ValueError with an operator-readable message on the first invalid item,
    so nothing is sent to the vehicle unless the whole mission is valid.
    `px4`: PX4 rules (otherwise generic MAVLink, as before).
    """
    ml = mavutil.mavlink
    if not isinstance(waypoints, list) or not waypoints:
        raise ValueError("waypoints array required")
    if len(waypoints) > MAX_MISSION_ITEMS:
        raise ValueError(f"mission has {len(waypoints)} items; maximum is {MAX_MISSION_ITEMS}")
    ceiling = max_mission_alt_m()
    frame_global = int(getattr(ml, "MAV_FRAME_GLOBAL", 0))
    frame_rel = int(getattr(ml, "MAV_FRAME_GLOBAL_RELATIVE_ALT", 3))
    items: List[Dict[str, Any]] = []
    first_pos = None

    for idx, wp in enumerate(waypoints):
        label = f"waypoint {idx + 1}"
        if not isinstance(wp, dict):
            raise ValueError(f"{label} is not an object")
        action = str(wp.get("action") or "flythrough").lower()
        params = wp.get("actionParams") or {}
        if not isinstance(params, dict):
            raise ValueError(f"{label} actionParams must be an object")
        cmd, p = action_to_command(mavutil, action, params)
        p = [finite(v, f"{label} param{i + 1}") for i, v in enumerate(p)]
        check_action_ranges(action, p, idx, len(waypoints), label)
        if ardupilot and action == "condition_change_alt":
            # ArduPilot's mission library has no CONDITION_CHANGE_ALT (checked
            # against 4.7.3 SITL: the upload is rejected as UNSUPPORTED).
            raise ValueError(f"{label}: ArduPilot does not support 'change altitude' mission items; "
                             "use a waypoint at the new altitude instead")
        if px4 and action == "condition_change_alt":
            # PX4's mission manager has no CONDITION_CHANGE_ALT (mavlink_mission.cpp
            # answers UNSUPPORTED; seen in PX4 v1.18 SITL). Refused here, before the
            # upload clears the vehicle's mission.
            raise ValueError(f"{label}: PX4 does not support 'change altitude' mission items; "
                             "use a waypoint at the new altitude instead")
        if action == "do_jump":
            # The planner numbers waypoints from 1. ArduPilot keeps seq 0 for
            # home (we send a placeholder), so waypoint n is seq n there; on
            # other autopilots waypoint n is seq n - 1.
            p[0] = p[0] if ardupilot else p[0] - 1
        if action == "do_set_roi" and not ardupilot:
            # PX4 (checked on v1.18 SITL) rejects DO_SET_ROI with a location
            # (INVALID_PARAM5_X, failing the whole upload); its param1 0 even
            # means "no ROI" there. DO_SET_ROI_LOCATION is the location form.
            cmd, p = MAV_CMD_DO_SET_ROI_LOCATION, [0.0, 0.0, 0.0, 0.0] + p[4:]
        frame = frame_from_params(mavutil, params)

        positioned = action in POSITIONED_ACTIONS or (action == "custom_command" and 16 <= cmd < 100)
        if positioned:
            lat, lng = validate_lat_lng(wp.get("lat"), wp.get("lng"), label)
            raw_alt = wp.get("altitude", wp.get("alt"))
            if raw_alt is None:
                raise ValueError(f"{label} has no altitude")
            alt = finite(raw_alt, f"{label} altitude")
            if frame == frame_global:
                if not -500.0 <= alt <= 9000.0:
                    raise ValueError(f"{label} AMSL altitude {alt} m outside [-500, 9000]")
            else:
                if alt < 0 or alt > ceiling:
                    raise ValueError(f"{label} altitude {alt} m outside [0, {ceiling:g}] m AGL")
                if action == "takeoff" and alt <= 0:
                    raise ValueError(f"{label} takeoff altitude must be > 0")
            x, y, z = deg_to_e7(lat), deg_to_e7(lng), alt
            if first_pos is None:
                first_pos = (x, y)
        elif action == "rtl":
            frame, x, y, z = frame_rel, 0, 0, 0.0
        elif action == "do_set_roi":
            lat, lng = validate_lat_lng(params.get("roiLat"), params.get("roiLng"), f"{label} ROI")
            frame, x, y, z = frame_rel, deg_to_e7(lat), deg_to_e7(lng), p[6]
        elif action == "do_set_home" and int(p[0]) == 0:
            lat, lng = validate_lat_lng(params.get("homeLat"), params.get("homeLng"), f"{label} home")
            # DO_SET_HOME altitude is AMSL.
            frame, x, y, z = frame_global, deg_to_e7(lat), deg_to_e7(lng), p[6]
        else:
            # DO_* / CONDITION_* items: params 5-7 travel in x/y/z (MAV_FRAME_MISSION).
            frame, x, y, z = MAV_FRAME_MISSION, int(round(p[4])), int(round(p[5])), p[6]

        items.append({
            "frame": int(frame),
            "command": int(cmd),
            "autocontinue": int(wp.get("autocontinue", 1)),
            "params": p[:4],
            "x": int(x),
            "y": int(y),
            "z": float(z),
        })

    if ardupilot:
        # ArduPilot reserves seq 0 for home and overwrites it, which used to
        # silently drop the operator's first waypoint. Send a placeholder home.
        hx, hy = first_pos if first_pos else (0, 0)
        items.insert(0, {
            "frame": frame_global, "command": int(ml.MAV_CMD_NAV_WAYPOINT), "autocontinue": 1,
            "params": [0.0, 0.0, 0.0, 0.0], "x": hx, "y": hy, "z": 0.0,
        })
    for seq, item in enumerate(items):
        item["seq"] = seq
        item["current"] = 1 if seq == 0 else 0
    return items


def run_upload(mav, mavutil, items: List[Dict[str, Any]], timeout: float) -> Dict[str, Any]:
    """MAVLink mission upload protocol. Success only on MISSION_ACK ACCEPTED
    after every item has been requested and sent."""
    ml = mavutil.mavlink
    n = len(items)
    mav.mav.mission_clear_all_send(mav.target_system, mav.target_component)
    t0 = time.time()
    clear_ack = None
    while time.time() - t0 < min(timeout, 5.0):
        msg = mav.recv_match(type="MISSION_ACK", blocking=True, timeout=0.5)
        if msg is not None:
            clear_ack = int(msg.type)
            break
    if clear_ack is not None and clear_ack != 0:
        return {"success": False, "error": f"Clearing mission rejected: {MAV_MISSION_RESULT_NAMES.get(clear_ack, clear_ack)}"}

    mav.mav.mission_count_send(mav.target_system, mav.target_component, n)
    served = set()
    started = time.time()
    while time.time() - started < timeout:
        msg = mav.recv_match(type=["MISSION_REQUEST", "MISSION_REQUEST_INT", "MISSION_ACK"], blocking=True, timeout=1.0)
        if msg is None:
            continue
        if msg.get_type() == "MISSION_ACK":
            result = int(msg.type)
            name = MAV_MISSION_RESULT_NAMES.get(result, f"UNKNOWN_{result}")
            if result == 0 and len(served) == n:
                return {"success": True, "uploadedItems": n, "ack": name}
            if result == 0:
                return {"success": False, "error": f"Vehicle accepted after only {len(served)}/{n} items", "ack": name}
            return {"success": False, "error": f"Vehicle rejected mission: {name}", "ack": name, "sentItems": len(served)}
        seq = int(msg.seq)
        if seq < 0 or seq >= n:
            continue
        it = items[seq]
        mav.mav.mission_item_int_send(
            mav.target_system, mav.target_component, seq, it["frame"], it["command"],
            it["current"], it["autocontinue"], *it["params"], it["x"], it["y"], it["z"],
            ml.MAV_MISSION_TYPE_MISSION,
        )
        served.add(seq)
    return {"success": False, "error": f"Mission upload timed out after {len(served)}/{n} items (no MISSION_ACK)"}


def validate_payload(mavutil, payload) -> Dict[str, Any]:
    """Offline check with exactly the rules an upload uses (no vehicle link).
    `autopilot` is "ardupilot" (default), "px4", or anything else for generic MAVLink."""
    if not isinstance(payload, dict):
        raise ValueError("payload must be an object")
    waypoints = payload.get("waypoints", [])
    name = str(payload.get("autopilot") or "ardupilot").lower()
    items = build_mission_items(mavutil, waypoints, ardupilot=name == "ardupilot", px4=name == "px4")
    return {"success": True, "valid": True, "count": len(waypoints), "items": len(items)}


# MAVLink common.xml values used to build mission items, for offline
# validation on a machine without pymavlink. They are fixed by the spec.
_COMMON = SimpleNamespace(
    MAV_CMD_NAV_WAYPOINT=16, MAV_CMD_NAV_LOITER_TURNS=18, MAV_CMD_NAV_LOITER_TIME=19,
    MAV_CMD_NAV_RETURN_TO_LAUNCH=20, MAV_CMD_NAV_LAND=21, MAV_CMD_NAV_TAKEOFF=22,
    MAV_CMD_NAV_SPLINE_WAYPOINT=82, MAV_CMD_CONDITION_DELAY=112, MAV_CMD_CONDITION_CHANGE_ALT=113,
    MAV_CMD_CONDITION_DISTANCE=114, MAV_CMD_CONDITION_YAW=115, MAV_CMD_DO_JUMP=177,
    MAV_CMD_DO_CHANGE_SPEED=178, MAV_CMD_DO_SET_HOME=179, MAV_CMD_DO_SET_SERVO=183,
    MAV_CMD_DO_SET_ROI=201, MAV_CMD_DO_MOUNT_CONTROL=205, MAV_CMD_DO_SET_CAM_TRIGG_DIST=206,
    MAV_FRAME_GLOBAL=0, MAV_FRAME_GLOBAL_RELATIVE_ALT=3, MAV_FRAME_GLOBAL_TERRAIN_ALT=10,
)


def offline_mavutil():
    try:
        from pymavlink import mavutil
        return mavutil
    except Exception:
        return SimpleNamespace(mavlink=_COMMON)


def cmd_validate(args):
    mavutil = offline_mavutil()
    try:
        print(json.dumps(validate_payload(mavutil, json.load(sys.stdin))))
    except Exception as e:
        print(json.dumps({"success": True, "valid": False, "error": str(e)}))


def cmd_upload(args):
    mavutil = require_mavutil()
    try:
        payload = json.load(sys.stdin)
        waypoints = payload.get("waypoints", [])
        if not isinstance(waypoints, list) or len(waypoints) == 0:
            raise RuntimeError("waypoints array required")
        # Validate before opening the link: an invalid mission never touches the vehicle.
        build_mission_items(mavutil, waypoints, ardupilot=False)
        mav = connect_mav(mavutil, args.connection, args.timeout)
        items = build_mission_items(mavutil, waypoints, ardupilot=mav.mouse_autopilot == MAV_AUTOPILOT_ARDUPILOTMEGA,
                                    px4=mav.mouse_autopilot == MAV_AUTOPILOT_PX4)
        result = run_upload(mav, mavutil, items, args.timeout + 20)
        print(json.dumps(result))
        if not result.get("success"):
            sys.exit(3)
    except Exception as e:
        print(json.dumps({"success": False, "error": str(e)}))
        sys.exit(1)


def command_to_action(mavutil, command: int):
    mapping = {
        int(mavutil.mavlink.MAV_CMD_NAV_WAYPOINT): "flythrough",
        int(mavutil.mavlink.MAV_CMD_NAV_SPLINE_WAYPOINT): "spline_waypoint",
        int(mavutil.mavlink.MAV_CMD_NAV_LOITER_TIME): "hover",
        int(mavutil.mavlink.MAV_CMD_NAV_LOITER_TURNS): "loiter_turns",
        int(mavutil.mavlink.MAV_CMD_NAV_RETURN_TO_LAUNCH): "rtl",
        int(mavutil.mavlink.MAV_CMD_NAV_TAKEOFF): "takeoff",
        int(mavutil.mavlink.MAV_CMD_NAV_LAND): "land",
        int(mavutil.mavlink.MAV_CMD_DO_SET_SERVO): "do_set_servo",
        int(mavutil.mavlink.MAV_CMD_DO_SET_ROI): "do_set_roi",
        MAV_CMD_DO_SET_ROI_LOCATION: "do_set_roi",
        int(mavutil.mavlink.MAV_CMD_DO_SET_HOME): "do_set_home",
        int(mavutil.mavlink.MAV_CMD_DO_JUMP): "do_jump",
        int(mavutil.mavlink.MAV_CMD_DO_MOUNT_CONTROL): "do_mount_control",
        int(mavutil.mavlink.MAV_CMD_DO_SET_CAM_TRIGG_DIST): "do_set_cam_trig_dist",
        int(mavutil.mavlink.MAV_CMD_DO_CHANGE_SPEED): "do_change_speed",
        int(mavutil.mavlink.MAV_CMD_CONDITION_DELAY): "condition_delay",
        int(mavutil.mavlink.MAV_CMD_CONDITION_YAW): "condition_yaw",
        int(mavutil.mavlink.MAV_CMD_CONDITION_DISTANCE): "condition_distance",
        int(mavutil.mavlink.MAV_CMD_CONDITION_CHANGE_ALT): "condition_change_alt",
    }
    return mapping.get(int(command), "custom_command")


MAV_MISSION_ACCEPTED = 0
MAV_MISSION_OPERATION_CANCELLED = 15


def send_download_ack(mav, mavutil, accepted: bool) -> None:
    result = MAV_MISSION_ACCEPTED if accepted else MAV_MISSION_OPERATION_CANCELLED
    try:
        mav.mav.mission_ack_send(mav.target_system, mav.target_component, result,
                                 mavutil.mavlink.MAV_MISSION_TYPE_MISSION)
    except Exception:
        pass  # the items are already read; a failed ack must not lose them


def cmd_download(args):
    mavutil = require_mavutil()
    try:
        mav = connect_mav(mavutil, args.connection, args.timeout)
        mav.mav.mission_request_list_send(mav.target_system, mav.target_component, mavutil.mavlink.MAV_MISSION_TYPE_MISSION)

        count = None
        started = time.time()
        while time.time() - started < args.timeout:
            msg = mav.recv_match(type=["MISSION_COUNT"], blocking=True, timeout=1.2)
            if msg is None:
                continue
            count = int(msg.count)
            break
        if count is None:
            raise RuntimeError("Unable to get mission count")

        items = []
        missing = []
        home = None
        is_ardupilot = getattr(mav, "mouse_autopilot", 0) == MAV_AUTOPILOT_ARDUPILOTMEGA
        for i in range(count):
            mav.mav.mission_request_int_send(
                mav.target_system,
                mav.target_component,
                i,
                mavutil.mavlink.MAV_MISSION_TYPE_MISSION,
            )
            got = None
            t0 = time.time()
            while time.time() - t0 < 2.2:
                msg = mav.recv_match(type=["MISSION_ITEM_INT", "MISSION_ITEM"], blocking=True, timeout=0.8)
                if msg is None:
                    continue
                if int(msg.seq) == i:
                    got = msg
                    break
            if got is None:
                missing.append(i)
                continue

            if got.get_type() == "MISSION_ITEM_INT":
                lat = float(got.x) / 1e7
                lon = float(got.y) / 1e7
                alt = float(got.z)
            else:
                lat = float(got.x)
                lon = float(got.y)
                alt = float(got.z)
            # MISSION_ITEM_INT carries params 5-7 in x/y/z (lat/lng scaled 1e7 in
            # global frames); it has no param5..param7 attributes.
            if int(got.frame) == MAV_FRAME_MISSION:
                p5, p6, p7 = float(got.x), float(got.y), float(got.z)
            else:
                p5, p6, p7 = lat, lon, alt
            if is_ardupilot and i == 0:
                # seq 0 is ArduPilot's home position, not an operator waypoint.
                home = {"lat": lat, "lng": lon, "altitude": alt}
                continue
            action = command_to_action(mavutil, int(got.command))
            action_params = {}
            if action == "hover":
                action_params = {"hoverTime": int(got.param1 or 5)}
            elif action == "loiter_turns":
                action_params = {"turns": float(got.param1 or 1), "radius": float(got.param3 or 20)}
            elif action == "do_set_servo":
                action_params = {"servoChannel": int(got.param1 or 9), "servoPwm": int(got.param2 or 1700)}
            elif action == "do_set_roi":
                action_params = {"roiLat": p5, "roiLng": p6, "roiAlt": p7}
            elif action == "do_change_speed":
                action_params = {"speedMps": float(got.param2 or 5)}
            elif action == "do_set_cam_trig_dist":
                action_params = {"distanceM": float(got.param1 or 0)}
            elif action == "do_mount_control":
                action_params = {"pitchDeg": float(got.param1 or 0), "rollDeg": float(got.param2 or 0), "yawDeg": float(got.param3 or 0)}
            elif action == "do_set_home":
                action_params = {"useCurrent": float(got.param1 or 1), "homeLat": p5, "homeLng": p6, "homeAlt": p7}
            elif action == "do_jump":
                # Back to the planner's 1-based waypoint numbers (see build_mission_items).
                action_params = {"targetSeq": int(got.param1) + (0 if is_ardupilot else 1), "repeatCount": int(got.param2)}
            elif action == "condition_delay":
                action_params = {"delaySec": int(got.param1 or 5)}
            elif action == "condition_yaw":
                action_params = {"yawDeg": float(got.param1 or 0), "yawSpeedDegS": float(got.param2 or 0), "direction": float(got.param3 or 1), "relative": float(got.param4 or 0)}
            elif action == "condition_distance":
                action_params = {"distanceM": float(got.param1 or 0)}
            elif action == "condition_change_alt":
                action_params = {"rateMps": float(got.param1 or 0), "targetAltM": p7}
            elif action == "custom_command":
                action_params = {
                    "command": int(got.command),
                    "param1": float(got.param1 or 0),
                    "param2": float(got.param2 or 0),
                    "param3": float(got.param3 or 0),
                    "param4": float(got.param4 or 0),
                    "param5": p5,
                    "param6": p6,
                    "param7": p7,
                }

            frame_name = "relative"
            if int(got.frame) == int(getattr(mavutil.mavlink, "MAV_FRAME_GLOBAL", 0)):
                frame_name = "amsl"
            elif int(got.frame) == int(getattr(mavutil.mavlink, "MAV_FRAME_GLOBAL_TERRAIN_ALT", 10)):
                frame_name = "terrain"
            action_params["frame"] = frame_name

            items.append(
                {
                    "order": len(items) + 1,
                    "lat": lat,
                    "lng": lon,
                    "altitude": alt,
                    "action": action,
                    "actionParams": action_params,
                    "current": int(getattr(got, "current", 0)),
                    "autocontinue": int(getattr(got, "autocontinue", 1)),
                    "command": int(got.command),
                    "frame": int(got.frame),
                }
            )

        # Close the transfer (MAVLink mission protocol: the receiver acks the
        # last item). PX4 otherwise stays in its download state and answers the
        # next upload with "Busy" until its own timeout.
        if count > 0:
            send_download_ack(mav, mavutil, accepted=not missing)
        if missing:
            # A partial mission must never be presented as the vehicle's mission.
            print(json.dumps({"success": False, "error": f"Missing mission items {missing} of {count}", "missing": missing}))
            sys.exit(3)
        print(json.dumps({"success": True, "count": len(items), "waypoints": items, "home": home}))
    except Exception as e:
        print(json.dumps({"success": False, "error": str(e)}))
        sys.exit(1)


def main():
    p = argparse.ArgumentParser()
    sub = p.add_subparsers(dest="cmd", required=True)

    up = sub.add_parser("upload")
    up.add_argument("--connection", required=True)
    up.add_argument("--timeout", type=float, default=12.0)
    up.set_defaults(fn=cmd_upload)

    val = sub.add_parser("validate")
    val.set_defaults(fn=cmd_validate)

    down = sub.add_parser("download")
    down.add_argument("--connection", required=True)
    down.add_argument("--timeout", type=float, default=12.0)
    down.set_defaults(fn=cmd_download)

    args = p.parse_args()
    args.fn(args)


if __name__ == "__main__":
    main()
