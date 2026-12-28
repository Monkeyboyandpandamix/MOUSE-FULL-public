#!/usr/bin/env python3
"""Raw mission read / verified write for the lost-link route retrace (LOST-LINK-b).

The lost-link route (server/services/retrace.ts) appends a return path to the
vehicle's mission. The operator's own items must reach the vehicle again
exactly as they were, so this bridge works on raw MISSION_ITEM_INT fields
(frame, command, param1-4, x, y, z, autocontinue) instead of the planner's
waypoint format, which does not carry every field.

  read  --connection C            -> {"success", "autopilot", "items": [raw], "home"}
  write --connection C  (stdin: {"expected": [raw], "items": [raw]})
        Refuses when the vehicle is armed, when its mission is no longer
        `expected` (changed since it was read), or when an item is a command
        a mission must never carry. Uploads `items`, reads the mission back
        and succeeds only if every item came back as sent.

Raw item: {"seq", "frame", "command", "params": [p1, p2, p3, p4], "x", "y", "z", "autocontinue"}.
x/y are degrees * 1e7 in global frames. NaN params travel as null (JSON has no NaN).
ArduPilot keeps home at seq 0 and rewrites it, so seq 0 is not compared there.
"""
import argparse
import json
import math
import sys
import time
from typing import Any, Dict, List, Optional

from mavlink_common import (
    MAV_AUTOPILOT_ARDUPILOTMEGA,
    is_armed,
    no_heartbeat_message,
    open_mavlink,
    parse_connection,
)
from mavlink_mission import FORBIDDEN_MISSION_COMMANDS, MAX_MISSION_ITEMS, run_upload

MAV_AUTOPILOT_PX4 = 12
FLOAT_TOL = 1e-3


def _f(v) -> Optional[float]:
    """float or None for NaN (JSON-safe)."""
    v = float(v)
    return None if math.isnan(v) else v


def _nan(v) -> float:
    return float("nan") if v is None else float(v)


def raw_from_msg(msg) -> Dict[str, Any]:
    if msg.get_type() == "MISSION_ITEM_INT":
        x, y = int(msg.x), int(msg.y)
    else:  # MISSION_ITEM (float degrees) from an autopilot that ignored the INT request
        x, y = int(round(float(msg.x) * 1e7)), int(round(float(msg.y) * 1e7))
    return {
        "seq": int(msg.seq),
        "frame": int(msg.frame),
        "command": int(msg.command),
        "params": [_f(msg.param1), _f(msg.param2), _f(msg.param3), _f(msg.param4)],
        "x": x,
        "y": y,
        "z": _f(msg.z),
        "autocontinue": int(msg.autocontinue),
    }


def _close(a, b) -> bool:
    if a is None or b is None:
        return a is None and b is None
    return abs(float(a) - float(b)) <= FLOAT_TOL * max(1.0, abs(float(a)))


# MISSION_ITEM_INT frames (5, 6, 11) are stored and reported as their plain forms (0, 3, 10).
_PLAIN_FRAME = {5: 0, 6: 3, 11: 10}


def plain_frame(frame) -> int:
    return _PLAIN_FRAME.get(int(frame), int(frame))


def item_equal(a: Dict[str, Any], b: Dict[str, Any]) -> bool:
    if plain_frame(a["frame"]) != plain_frame(b["frame"]) or int(a["command"]) != int(b["command"]):
        return False
    if int(a["x"]) != int(b["x"]) or int(a["y"]) != int(b["y"]):
        return False
    if int(a.get("autocontinue", 1)) != int(b.get("autocontinue", 1)):
        return False
    if not _close(a["z"], b["z"]):
        return False
    return all(_close(p, q) for p, q in zip(a["params"], b["params"]))


def missions_equal(a: List[Dict[str, Any]], b: List[Dict[str, Any]], ardupilot: bool) -> Optional[str]:
    """None when equal; else the first difference, for the operator."""
    if len(a) != len(b):
        return f"{len(b)} items where {len(a)} were expected"
    for i, (x, y) in enumerate(zip(a, b)):
        if ardupilot and i == 0:
            continue  # home
        if not item_equal(x, y):
            return f"item {i} differs"
    return None


def check_items(items: Any) -> List[Dict[str, Any]]:
    if not isinstance(items, list) or not items:
        raise ValueError("items must be a non-empty list")
    if len(items) > MAX_MISSION_ITEMS + 1:
        raise ValueError(f"mission has {len(items)} items; maximum is {MAX_MISSION_ITEMS}")
    out = []
    for i, it in enumerate(items):
        if not isinstance(it, dict):
            raise ValueError(f"item {i} is not an object")
        cmd = int(it["command"])
        if cmd in FORBIDDEN_MISSION_COMMANDS:
            raise ValueError(f"item {i}: command {cmd} is not allowed in a mission")
        params = it.get("params")
        if not isinstance(params, list) or len(params) != 4:
            raise ValueError(f"item {i}: params must be 4 numbers")
        z = it.get("z")
        if z is not None and not math.isfinite(float(z)):
            raise ValueError(f"item {i}: z must be finite")
        out.append({
            "seq": i,
            "frame": int(it["frame"]),
            "command": cmd,
            "params": [_nan(p) for p in params],
            "x": int(it["x"]),
            "y": int(it["y"]),
            "z": _nan(z),
            "autocontinue": int(it.get("autocontinue", 1)),
            "current": 1 if i == 0 else 0,
        })
    return out


def connect(mavutil, conn: str, timeout: float):
    conn_str = parse_connection(conn)
    if not conn_str:
        raise RuntimeError("Connection string required")
    mav = open_mavlink(mavutil, conn_str)
    deadline = time.time() + timeout
    while time.time() < deadline:
        hb = mav.recv_match(type="HEARTBEAT", blocking=True, timeout=1.0)
        # The flight controller's heartbeat, not another ground station's.
        if hb is not None and int(hb.autopilot) != int(mavutil.mavlink.MAV_AUTOPILOT_INVALID):
            mav.target_system = hb.get_srcSystem()
            mav.target_component = hb.get_srcComponent()
            mav.mouse_autopilot = int(hb.autopilot)
            mav.mouse_heartbeat = hb
            return mav
    raise RuntimeError(no_heartbeat_message())


def autopilot_name(ap: int) -> str:
    return "ardupilot" if ap == MAV_AUTOPILOT_ARDUPILOTMEGA else "px4" if ap == MAV_AUTOPILOT_PX4 else "other"


def download_raw(mav, mavutil, timeout: float) -> List[Dict[str, Any]]:
    ml = mavutil.mavlink
    count = None
    for _ in range(3):
        mav.mav.mission_request_list_send(mav.target_system, mav.target_component, ml.MAV_MISSION_TYPE_MISSION)
        msg = mav.recv_match(type="MISSION_COUNT", blocking=True, timeout=max(1.0, timeout / 3))
        if msg is not None:
            count = int(msg.count)
            break
    if count is None:
        raise RuntimeError("Unable to get mission count")
    items = []
    for i in range(count):
        got = None
        for _ in range(3):
            mav.mav.mission_request_int_send(mav.target_system, mav.target_component, i, ml.MAV_MISSION_TYPE_MISSION)
            t0 = time.time()
            while time.time() - t0 < 1.5:
                msg = mav.recv_match(type=["MISSION_ITEM_INT", "MISSION_ITEM"], blocking=True, timeout=0.5)
                if msg is not None and int(msg.seq) == i:
                    got = msg
                    break
            if got is not None:
                break
        if got is None:
            raise RuntimeError(f"Missing mission item {i} of {count}")
        items.append(raw_from_msg(got))
    # Close the transaction the way a ground station does.
    mav.mav.mission_ack_send(mav.target_system, mav.target_component, 0, ml.MAV_MISSION_TYPE_MISSION)
    return items


def cmd_read(args):
    from pymavlink import mavutil
    try:
        mav = connect(mavutil, args.connection, args.timeout)
        items = download_raw(mav, mavutil, args.timeout)
        ardupilot = mav.mouse_autopilot == MAV_AUTOPILOT_ARDUPILOTMEGA
        home = None
        if ardupilot and items:
            h = items[0]
            home = {"lat": h["x"] / 1e7, "lng": h["y"] / 1e7, "altitude": h["z"]}
        print(json.dumps({"success": True, "autopilot": autopilot_name(mav.mouse_autopilot), "items": items, "home": home}))
    except Exception as e:
        print(json.dumps({"success": False, "error": str(e)}))
        sys.exit(1)


def cmd_write(args):
    from pymavlink import mavutil
    try:
        payload = json.load(sys.stdin)
        items = check_items(payload.get("items"))
        expected = payload.get("expected")
        if not isinstance(expected, list):
            raise ValueError("expected (the mission as read) is required")
        mav = connect(mavutil, args.connection, args.timeout)
        if is_armed(mav.mouse_heartbeat):
            raise RuntimeError("Vehicle is armed: the mission is only changed on the ground")
        ardupilot = mav.mouse_autopilot == MAV_AUTOPILOT_ARDUPILOTMEGA
        current = download_raw(mav, mavutil, args.timeout)
        diff = missions_equal(expected, current, ardupilot)
        if diff is not None:
            raise RuntimeError(f"The vehicle's mission changed since it was read ({diff}); nothing written")
        result = run_upload(mav, mavutil, items, args.timeout + 20)
        if not result.get("success"):
            print(json.dumps(result))
            sys.exit(3)
        back = download_raw(mav, mavutil, args.timeout)
        sent = [dict(it, params=[_f(p) for p in it["params"]], z=_f(it["z"])) for it in items]
        diff = missions_equal(sent, back, ardupilot)
        if diff is not None:
            print(json.dumps({"success": False, "error": f"Read-back does not match what was sent ({diff})", "items": back}))
            sys.exit(3)
        print(json.dumps({"success": True, "uploadedItems": len(items), "verified": True, "items": back}))
    except Exception as e:
        print(json.dumps({"success": False, "error": str(e)}))
        sys.exit(1)


def main():
    p = argparse.ArgumentParser()
    sub = p.add_subparsers(dest="cmd", required=True)
    for name, fn in (("read", cmd_read), ("write", cmd_write)):
        s = sub.add_parser(name)
        s.add_argument("--connection", required=True)
        s.add_argument("--timeout", type=float, default=12.0)
        s.set_defaults(fn=fn)
    args = p.parse_args()
    args.fn(args)


if __name__ == "__main__":
    main()
