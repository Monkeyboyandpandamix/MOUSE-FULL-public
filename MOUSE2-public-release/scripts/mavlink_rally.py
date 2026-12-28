#!/usr/bin/env python3
import argparse
import json
import sys
import time


def parse_connection(conn: str) -> str:
    conn = (conn or "").strip()
    if not conn:
        return ""
    if conn.startswith("serial:"):
        parts = conn.split(":")
        if len(parts) >= 3:
            return f"{parts[1]},{parts[2] or '57600'}"
    return conn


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
    from mavlink_common import legacy_fence_rally_refusal
    refusal = legacy_fence_rally_refusal(getattr(hb, "autopilot", None), "Rally points")
    if refusal:
        raise RuntimeError(refusal)
    return mav


def wait_param(mav, name: str, timeout: float = 3.0):
    name = name.upper()
    mav.mav.param_request_read_send(mav.target_system, mav.target_component, name.encode("utf-8"), -1)
    t0 = time.time()
    while time.time() - t0 < timeout:
        msg = mav.recv_match(type="PARAM_VALUE", blocking=True, timeout=0.6)
        if msg is None:
            continue
        pname = (msg.param_id.decode("utf-8", errors="ignore") if isinstance(msg.param_id, (bytes, bytearray)) else str(msg.param_id)).rstrip("\x00")
        if pname.upper() == name:
            return float(msg.param_value)
    return None


def set_param(mav, mavutil, name: str, value: float):
    mav.mav.param_set_send(
        mav.target_system,
        mav.target_component,
        name.encode("utf-8"),
        float(value),
        mavutil.mavlink.MAV_PARAM_TYPE_REAL32,
    )
    time.sleep(0.1)


MAX_RALLY_POINTS = 10


def encode_rally_point(p, idx: int):
    """RALLY_POINT (ardupilotmega.xml): lat/lng int32 degE7, alt/break_alt int16 m,
    land_dir uint16 centidegrees, flags uint8. Floats in degrees used to be sent
    here, which pymavlink rejects only after RALLY_TOTAL was already changed."""
    from mavlink_common import deg_to_e7, finite, validate_lat_lng

    label = f"rally point {idx + 1}"
    lat, lng = validate_lat_lng(p.get("lat"), p.get("lng"), label)
    raw_alt = p.get("alt", p.get("altitude"))
    if raw_alt is None:
        raise ValueError(f"{label} has no altitude")
    alt = finite(raw_alt, f"{label} altitude")
    break_alt = finite(p.get("breakAlt", alt), f"{label} breakAlt")
    for name, v in (("altitude", alt), ("breakAlt", break_alt)):
        if not -32768 <= round(v) <= 32767:
            raise ValueError(f"{label} {name} {v} m does not fit int16")
    land_dir_deg = finite(p.get("landDir", 0), f"{label} landDir") % 360.0
    flags = int(p.get("flags", 0))
    if not 0 <= flags <= 255:
        raise ValueError(f"{label} flags must be 0-255")
    return {
        "lat": deg_to_e7(lat),
        "lng": deg_to_e7(lng),
        "alt": int(round(alt)),
        "break_alt": int(round(break_alt)),
        "land_dir": int(round(land_dir_deg * 100)) % 36000,
        "flags": flags,
    }


def decode_rally_point(msg):
    return {
        "lat": float(msg.lat) / 1e7,
        "lng": float(msg.lng) / 1e7,
        "altitude": float(msg.alt),
        "breakAlt": float(msg.break_alt),
        "landDir": float(msg.land_dir) / 100.0,
        "flags": int(msg.flags),
    }


def fetch_rally_point(mav, idx: int, timeout: float = 2.2):
    mav.mav.rally_fetch_point_send(mav.target_system, mav.target_component, idx)
    t0 = time.time()
    while time.time() - t0 < timeout:
        msg = mav.recv_match(type="RALLY_POINT", blocking=True, timeout=0.8)
        if msg is None:
            continue
        if int(msg.idx) == idx:
            return msg
    return None


def cmd_upload(args):
    mavutil = require_mavutil()
    try:
        from mavlink_common import set_param_verified

        payload = json.load(sys.stdin)
        points = payload.get("points", [])
        if not isinstance(points, list):
            raise RuntimeError("points array required")
        if len(points) > MAX_RALLY_POINTS:
            raise RuntimeError(f"{len(points)} rally points given; maximum is {MAX_RALLY_POINTS}")
        encoded = [encode_rally_point(p, i) for i, p in enumerate(points)]  # validate before touching the FC

        mav = connect_mav(mavutil, args.connection, args.timeout)
        if not set_param_verified(mav, mavutil, "RALLY_TOTAL", len(encoded)):
            raise RuntimeError("Vehicle did not confirm RALLY_TOTAL")

        for idx, e in enumerate(encoded):
            mav.mav.rally_point_send(
                mav.target_system, mav.target_component, idx, len(encoded),
                e["lat"], e["lng"], e["alt"], e["break_alt"], e["land_dir"], e["flags"],
            )
            time.sleep(0.08)
        for idx, e in enumerate(encoded):
            got = fetch_rally_point(mav, idx)
            if got is None or int(got.lat) != e["lat"] or int(got.lng) != e["lng"]:
                raise RuntimeError(f"Rally point {idx + 1} did not verify")

        print(json.dumps({"success": True, "uploadedRallyPoints": len(encoded)}))
    except Exception as e:
        print(json.dumps({"success": False, "error": str(e)}))
        sys.exit(1)


def cmd_download(args):
    mavutil = require_mavutil()
    try:
        mav = connect_mav(mavutil, args.connection, args.timeout)
        total = wait_param(mav, "RALLY_TOTAL", args.timeout)
        if total is None:
            raise RuntimeError("Unable to read RALLY_TOTAL")
        count = int(total)
        points = []
        missing = []
        for idx in range(count):
            got = fetch_rally_point(mav, idx)
            if got is None:
                missing.append(idx)
                continue
            points.append(decode_rally_point(got))
        if missing:
            raise RuntimeError(f"Missing rally points {missing} of {count}")

        print(json.dumps({"success": True, "count": len(points), "points": points}))
    except Exception as e:
        print(json.dumps({"success": False, "error": str(e)}))
        sys.exit(1)


def main():
    p = argparse.ArgumentParser()
    sub = p.add_subparsers(dest="cmd", required=True)

    up = sub.add_parser("upload")
    up.add_argument("--connection", required=True)
    up.add_argument("--timeout", type=float, default=10.0)
    up.set_defaults(fn=cmd_upload)

    down = sub.add_parser("download")
    down.add_argument("--connection", required=True)
    down.add_argument("--timeout", type=float, default=10.0)
    down.set_defaults(fn=cmd_download)

    args = p.parse_args()
    args.fn(args)


if __name__ == "__main__":
    main()

