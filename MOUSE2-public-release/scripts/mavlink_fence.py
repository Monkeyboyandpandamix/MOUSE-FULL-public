#!/usr/bin/env python3
import argparse
import json
import sys
import time
from typing import Any, Dict, List, Optional

from mavlink_common import is_armed, set_param_verified, validate_lat_lng, finite

# ArduCopter FENCE_ACTION values. "hover" previously mapped to 3 (SmartRTL/RTL);
# the closest hold behaviour is 4 = Brake (or Land if Brake is unavailable).
FENCE_ACTIONS = {"warn": 0, "report": 0, "rtl": 1, "land": 2, "smart_rtl": 3, "hover": 4, "brake": 4}
FENCE_TYPE_ALT_MAX = 1
FENCE_TYPE_POLYGON = 4
FENCE_TYPE_ALT_MIN = 8
MAX_FENCE_VERTICES = 70


def build_fence_points(points: List[Dict[str, Any]], return_point: Optional[Dict[str, Any]] = None):
    """Legacy FENCE_POINT layout: idx 0 = return point, 1..n = vertices,
    n+1 = copy of vertex 1 to close the polygon. Returns [(lat, lng), ...]."""
    if not isinstance(points, list) or len(points) < 3:
        raise ValueError("Fence upload requires at least 3 points")
    verts = [validate_lat_lng(p.get("lat"), p.get("lng"), f"fence vertex {i + 1}") for i, p in enumerate(points)]
    if len(verts) > 1 and verts[0] == verts[-1]:
        verts = verts[:-1]  # caller already closed it
    if len(verts) < 3:
        raise ValueError("Fence upload requires at least 3 distinct points")
    if len(verts) > MAX_FENCE_VERTICES:
        raise ValueError(f"Fence has {len(verts)} vertices; maximum is {MAX_FENCE_VERTICES}")
    if return_point:
        ret = validate_lat_lng(return_point.get("lat"), return_point.get("lng"), "fence return point")
    else:
        ret = (sum(v[0] for v in verts) / len(verts), sum(v[1] for v in verts) / len(verts))
    return [ret] + verts + [verts[0]]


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
    refusal = legacy_fence_rally_refusal(getattr(hb, "autopilot", None), "Geofence")
    if refusal:
        raise RuntimeError(refusal)
    return mav


def wait_param(mav, name: str, timeout: float) -> Optional[float]:
    name = name.upper()
    mav.mav.param_request_read_send(mav.target_system, mav.target_component, name.encode("utf-8"), -1)
    started = time.time()
    while time.time() - started < timeout:
        msg = mav.recv_match(type="PARAM_VALUE", blocking=True, timeout=0.6)
        if msg is None:
            continue
        pname = (msg.param_id.decode("utf-8", errors="ignore") if isinstance(msg.param_id, (bytes, bytearray)) else str(msg.param_id)).rstrip("\x00")
        if pname.upper() == name:
            return float(msg.param_value)
    return None


def set_param(mav, mavutil, name: str, value: float, timeout: float = 3.0) -> None:
    """Set and verify; raise so a failed write can never be reported as success."""
    if not set_param_verified(mav, mavutil, name, value, timeout):
        raise RuntimeError(f"Vehicle did not confirm {name}={value}")


def cmd_upload(args):
    mavutil = require_mavutil()
    try:
        payload = json.load(sys.stdin)
        action = str(payload.get("action", "warn")).lower()
        if action not in FENCE_ACTIONS:
            raise ValueError(f"unknown fence action '{action}'")
        alt_min = payload.get("minAltitude")
        alt_max = payload.get("maxAltitude")
        alt_min = None if alt_min is None else finite(alt_min, "minAltitude")
        alt_max = None if alt_max is None else finite(alt_max, "maxAltitude")
        if alt_min is not None and alt_max is not None and alt_min >= alt_max:
            raise ValueError("minAltitude must be below maxAltitude")
        enable = bool(payload.get("enable", True))
        fence = build_fence_points(payload.get("points", []), payload.get("returnPoint"))

        mav = connect_mav(mavutil, args.connection, args.timeout)
        # Rewriting the fence requires disabling it; never do that in flight. The
        # answer must come from the flight controller: another GCS or a camera on
        # the same link reports base_mode 0 ("disarmed"), and no answer is not "disarmed".
        from mavlink_common import wait_autopilot_heartbeat
        hb = wait_autopilot_heartbeat(mav, 3.0)
        if hb is None:
            raise RuntimeError("Could not confirm the vehicle is disarmed (no flight-controller heartbeat); fence not changed")
        if is_armed(hb):
            raise RuntimeError("Vehicle is armed; disarm before uploading a fence")

        original_enable = wait_param(mav, "FENCE_ENABLE", 3.0)
        original_type = wait_param(mav, "FENCE_TYPE", 3.0)
        if original_enable is None:
            raise RuntimeError("Unable to read FENCE_ENABLE")

        set_param(mav, mavutil, "FENCE_ENABLE", 0)
        try:
            set_param(mav, mavutil, "FENCE_TOTAL", len(fence))
            for idx, (lat, lng) in enumerate(fence):
                mav.mav.fence_point_send(mav.target_system, mav.target_component, idx, len(fence), lat, lng)
                time.sleep(0.04)
            # Read back every point; a dropped packet must fail the upload.
            for idx, (lat, lng) in enumerate(fence):
                got = fetch_fence_point(mav, idx)
                if got is None or abs(got[0] - lat) > 1e-5 or abs(got[1] - lng) > 1e-5:
                    raise RuntimeError(f"Fence point {idx} did not verify")

            set_param(mav, mavutil, "FENCE_ACTION", FENCE_ACTIONS[action])
            fence_type = int(original_type or 0) | FENCE_TYPE_POLYGON
            if alt_max is not None:
                set_param(mav, mavutil, "FENCE_ALT_MAX", alt_max)
                fence_type |= FENCE_TYPE_ALT_MAX
            if alt_min is not None:
                set_param(mav, mavutil, "FENCE_ALT_MIN", alt_min)
                fence_type |= FENCE_TYPE_ALT_MIN
            set_param(mav, mavutil, "FENCE_TYPE", fence_type)
        except Exception:
            # Never leave the vehicle with its fence switched off because of us.
            try:
                set_param(mav, mavutil, "FENCE_ENABLE", original_enable)
            except Exception:
                pass
            raise

        if enable:
            set_param(mav, mavutil, "FENCE_ENABLE", 1)
        elif original_enable:
            set_param(mav, mavutil, "FENCE_ENABLE", original_enable)

        print(json.dumps({"success": True, "uploadedPoints": len(fence) - 2, "fenceTotal": len(fence), "enabled": bool(enable or original_enable)}))
    except Exception as e:
        print(json.dumps({"success": False, "error": str(e)}))
        sys.exit(1)


def fetch_fence_point(mav, idx: int, timeout: float = 2.5):
    mav.mav.fence_fetch_point_send(mav.target_system, mav.target_component, idx)
    started = time.time()
    while time.time() - started < timeout:
        msg = mav.recv_match(type="FENCE_POINT", blocking=True, timeout=0.6)
        if msg is None:
            continue
        if int(msg.idx) == idx:
            return float(msg.lat), float(msg.lng)
    return None


def cmd_download(args):
    mavutil = require_mavutil()
    try:
        mav = connect_mav(mavutil, args.connection, args.timeout)
        total = wait_param(mav, "FENCE_TOTAL", args.timeout)
        if total is None:
            raise RuntimeError("Unable to read FENCE_TOTAL")

        count = int(total)
        raw: List[Any] = []
        missing = []
        for idx in range(count):
            got = fetch_fence_point(mav, idx)
            if got is None:
                missing.append(idx)
            raw.append(got)
        if missing:
            raise RuntimeError(f"Missing fence points {missing} of {count}")
        # Strip the return point (idx 0) and the closing vertex (last == idx 1).
        verts = raw[1:] if count >= 4 else raw
        if len(verts) >= 2 and verts[-1] == verts[0]:
            verts = verts[:-1]
        return_point = {"lat": raw[0][0], "lng": raw[0][1]} if count >= 4 else None
        points: List[Dict[str, float]] = [{"lat": la, "lng": lo} for la, lo in verts]

        action = wait_param(mav, "FENCE_ACTION", 2.0)
        alt_min = wait_param(mav, "FENCE_ALT_MIN", 2.0)
        alt_max = wait_param(mav, "FENCE_ALT_MAX", 2.0)
        enabled = wait_param(mav, "FENCE_ENABLE", 2.0)

        print(
            json.dumps(
                {
                    "success": True,
                    "count": len(points),
                    "points": points,
                    "returnPoint": return_point,
                    "action": int(action) if action is not None else None,
                    "minAltitude": alt_min,
                    "maxAltitude": alt_max,
                    "enabled": bool(int(enabled)) if enabled is not None else None,
                }
            )
        )
    except Exception as e:
        print(json.dumps({"success": False, "error": str(e)}))
        sys.exit(1)


def main():
    p = argparse.ArgumentParser()
    sub = p.add_subparsers(dest="cmd", required=True)

    p_up = sub.add_parser("upload")
    p_up.add_argument("--connection", required=True)
    p_up.add_argument("--timeout", type=float, default=10.0)
    p_up.set_defaults(fn=cmd_upload)

    p_down = sub.add_parser("download")
    p_down.add_argument("--connection", required=True)
    p_down.add_argument("--timeout", type=float, default=10.0)
    p_down.set_defaults(fn=cmd_download)

    args = p.parse_args()
    args.fn(args)


if __name__ == "__main__":
    main()

