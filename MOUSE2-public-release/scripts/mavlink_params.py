#!/usr/bin/env python3
import argparse
import json
import os
import re
import subprocess
import sys
import time
from typing import Dict, Tuple


def parse_connection(conn: str) -> str:
    conn = (conn or "").strip()
    if not conn:
        return ""
    if conn.startswith("serial:"):
      # serial:/dev/ttyACM0:57600 -> /dev/ttyACM0,57600
      parts = conn.split(":")
      if len(parts) >= 3:
        port = parts[1]
        baud = parts[2] or "57600"
        return f"{port},{baud}"
    if conn.startswith("udp:"):
      # udp:127.0.0.1:14550 -> udp:127.0.0.1:14550
      return conn
    if conn.startswith("tcp:"):
      return conn
    return conn


def to_number(v):
    try:
        if isinstance(v, (int, float)):
            return v
        s = str(v)
        if re.match(r"^-?\d+$", s):
            return int(s)
        return float(s)
    except Exception:
        return v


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
    mav.mouse_autopilot = int(getattr(hb, "autopilot", 0) or 0)
    return mav


def is_px4(mav) -> bool:
    from mavlink_common import MAV_AUTOPILOT_PX4
    return getattr(mav, "mouse_autopilot", None) == MAV_AUTOPILOT_PX4


def param_name(msg) -> str:
    pid = msg.param_id
    return pid.decode('utf-8', errors='ignore').rstrip('\x00') if isinstance(pid, (bytes, bytearray)) else str(pid).rstrip('\x00')


def param_value(mav, msg) -> float:
    """PARAM_VALUE.param_value as a number. PX4 sends integer parameters
    byte-wise (an INT32 of 10 arrives as the float 1.4e-44); ArduPilot casts."""
    if is_px4(mav):
        from mavlink_common import px4_decode_param
        return px4_decode_param(msg.param_value, getattr(msg, "param_type", None))
    return msg.param_value


def decode_value(mav, value, param_type):
    """A PARAM_VALUE number for this vehicle (byte-wise integers on PX4)."""
    if is_px4(mav):
        from mavlink_common import px4_decode_param
        return float(px4_decode_param(value, param_type))
    return float(value)


def encode_value(mav, value, param_type):
    """The float to put in PARAM_SET.param_value (byte-wise integers on PX4)."""
    if is_px4(mav) and param_type is not None and 1 <= int(param_type) <= 6:
        from mavlink_common import px4_encode_param
        return px4_encode_param(value, 6)  # MAV_PARAM_TYPE_INT32
    return float(value)


def read_param(mav, pname: str, timeout: float):
    """The PARAM_VALUE message for one parameter, or None."""
    mav.mav.param_request_read_send(mav.target_system, mav.target_component, pname.encode('utf-8'), -1)
    started = time.time()
    while time.time() - started < timeout:
        msg = mav.recv_match(type='PARAM_VALUE', blocking=True, timeout=0.7)
        if msg is not None and param_name(msg).upper() == pname:
            return msg
    return None


def cmd_list(args):
    mavutil = require_mavutil()
    try:
        mav = connect_mav(mavutil, args.connection, args.timeout)
        mav.mav.param_request_list_send(mav.target_system, mav.target_component)

        started = time.time()
        last_rx = time.time()
        params: Dict[str, float] = {}
        expected_count = None

        while True:
            msg = mav.recv_match(type='PARAM_VALUE', blocking=True, timeout=0.8)
            now = time.time()
            if msg is not None:
                params[param_name(msg)] = param_value(mav, msg)
                expected_count = int(msg.param_count)
                last_rx = now

            # stop once we got all expected params or timed out after receiving data
            if expected_count is not None and len(params) >= expected_count:
                break
            if now - started > args.timeout:
                break
            if expected_count is not None and now - last_rx > 1.4:
                break

        items = [{"name": k, "value": params[k]} for k in sorted(params.keys())]
        print(json.dumps({
            "success": True,
            "count": len(items),
            "expectedCount": expected_count,
            "params": items,
        }))
    except Exception as e:
        print(json.dumps({"success": False, "error": str(e)}))
        sys.exit(1)


def cmd_get(args):
    mavutil = require_mavutil()
    try:
        mav = connect_mav(mavutil, args.connection, args.timeout)
        pname = args.name.strip().upper()
        msg = read_param(mav, pname, args.timeout)
        if msg is not None:
            print(json.dumps({"success": True, "name": param_name(msg), "value": param_value(mav, msg), "type": int(msg.param_type)}))
            return
        print(json.dumps({"success": False, "error": f"Parameter not found or timed out: {pname}"}))
        sys.exit(1)
    except Exception as e:
        print(json.dumps({"success": False, "error": str(e)}))
        sys.exit(1)


def cmd_set(args):
    mavutil = require_mavutil()
    try:
        mav = connect_mav(mavutil, args.connection, args.timeout)
        pname = args.name.strip().upper()
        value = float(args.value)

        ptype = int(args.param_type) if args.param_type is not None else mavutil.mavlink.MAV_PARAM_TYPE_REAL32
        wire_value = value
        if is_px4(mav):
            # PX4 refuses a write whose type differs from the parameter's
            # (mavlink_parameters.cpp: "param types mismatch") and takes
            # integers byte-wise: read the parameter's type, encode to match.
            from mavlink_common import px4_encode_param
            current = read_param(mav, pname, min(args.timeout, 4.0))
            if current is None:
                print(json.dumps({"success": False, "error": f"Parameter not found or timed out: {pname}"}))
                sys.exit(1)
            is_int = 1 <= int(current.param_type) <= 6
            ptype = mavutil.mavlink.MAV_PARAM_TYPE_INT32 if is_int else mavutil.mavlink.MAV_PARAM_TYPE_REAL32
            wire_value = px4_encode_param(value, ptype)
        mav.mav.param_set_send(
            mav.target_system,
            mav.target_component,
            pname.encode('utf-8'),
            wire_value,
            ptype,
        )

        started = time.time()
        while time.time() - started < args.timeout:
            msg = mav.recv_match(type='PARAM_VALUE', blocking=True, timeout=0.7)
            if msg is None:
                continue
            name = param_name(msg)
            if name.upper() == pname:
                print(json.dumps({"success": True, "name": name, "value": param_value(mav, msg), "type": int(msg.param_type)}))
                return

        print(json.dumps({"success": False, "error": f"Timed out waiting for ack on {pname}"}))
        sys.exit(1)
    except Exception as e:
        print(json.dumps({"success": False, "error": str(e)}))
        sys.exit(1)


def cmd_import(args):
    try:
        if args.file:
            with open(args.file, 'r', encoding='utf-8') as f:
                payload = json.load(f)
        else:
            payload = json.load(sys.stdin)

        raw = payload.get("params", payload)
        if isinstance(raw, dict):
            items = [{"name": k, "value": v} for k, v in raw.items()]
        elif isinstance(raw, list):
            items = raw
        else:
            raise RuntimeError("Invalid params payload")

        applied = []
        failed = []
        for item in items:
            name = str(item.get("name", "")).strip().upper()
            value = to_number(item.get("value"))
            if not name:
                continue
            # An argument list, not a shell line: names come from the imported file.
            rc = subprocess.run(
                [sys.executable, __file__, "set", "--connection", str(args.connection), "--name", name,
                 "--value", str(float(value)), "--timeout", str(args.timeout)],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            ).returncode
            if rc == 0:
                applied.append({"name": name, "value": value})
            else:
                failed.append({"name": name, "value": value})

        print(json.dumps({"success": True, "applied": applied, "failed": failed}))
    except Exception as e:
        print(json.dumps({"success": False, "error": str(e)}))
        sys.exit(1)


def main():
    p = argparse.ArgumentParser()
    sub = p.add_subparsers(dest="cmd", required=True)

    p_list = sub.add_parser("list")
    p_list.add_argument("--connection", required=True)
    p_list.add_argument("--timeout", type=float, default=10.0)
    p_list.set_defaults(fn=cmd_list)

    p_get = sub.add_parser("get")
    p_get.add_argument("--connection", required=True)
    p_get.add_argument("--name", required=True)
    p_get.add_argument("--timeout", type=float, default=6.0)
    p_get.set_defaults(fn=cmd_get)

    p_set = sub.add_parser("set")
    p_set.add_argument("--connection", required=True)
    p_set.add_argument("--name", required=True)
    p_set.add_argument("--value", required=True)
    p_set.add_argument("--param-type", required=False)
    p_set.add_argument("--timeout", type=float, default=6.0)
    p_set.set_defaults(fn=cmd_set)

    p_import = sub.add_parser("import")
    p_import.add_argument("--connection", required=True)
    p_import.add_argument("--file", required=False)
    p_import.add_argument("--timeout", type=float, default=6.0)
    p_import.set_defaults(fn=cmd_import)

    args = p.parse_args()
    args.fn(args)


if __name__ == "__main__":
    main()
