#!/usr/bin/env python3
"""Airframe bridge: read what the flight controller is configured as, and put a
motor-matrix Lua script on it.

  detect         --connection C [--timeout S]
      Reads FRAME_CLASS, FRAME_TYPE, MOT_PWM_*, SCR_ENABLE and SERVO1..32_FUNCTION
      over one connection (all requests sent at once) and prints
      {"success":true,"params":{...},"missing":[...],"mavType":N,"autopilot":N}.
      Interpreting the values is server-side (shared/airframe.ts).

  upload-script  --connection C --file LOCAL --name NAME.lua [--remote-dir DIR]
      Uploads LOCAL to the flight controller's scripts directory over MAVFTP
      and reads it back to verify. The vehicle must be disarmed. Remote
      directory: /APM/scripts when the board has /APM (ChibiOS boards with an
      SD card), else /scripts (SITL, whose MAVFTP root is its working
      directory). Linux boards keep scripts elsewhere: pass --remote-dir.
"""
import argparse
import json
import os
import re
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from mavlink_common import is_armed, no_heartbeat_message, open_mavlink, parse_connection  # noqa: E402

DETECTION_PARAMS = (
    ["FRAME_CLASS", "FRAME_TYPE", "MOT_PWM_MIN", "MOT_PWM_MAX", "MOT_PWM_TYPE", "MOT_SPIN_MAX", "SCR_ENABLE"]
    + [f"SERVO{i}_FUNCTION" for i in range(1, 33)]
)
SCRIPT_NAME_RE = re.compile(r"^[A-Za-z0-9_\-]{1,48}\.lua$")
REMOTE_DIR_RE = re.compile(r"^/?[A-Za-z0-9_\-]+(/[A-Za-z0-9_\-]+)*$")
MAX_SCRIPT_BYTES = 64 * 1024


def emit(obj, code=0):
    print(json.dumps(obj))
    sys.exit(code)


def param_id(msg):
    pid = msg.param_id
    if isinstance(pid, (bytes, bytearray)):
        pid = pid.decode("utf-8", errors="ignore")
    return str(pid).rstrip("\x00").upper()


def collect_params(mav, names, timeout, resend_s=1.5, clock=time.time):
    """Request every name at once; re-request the missing ones every resend_s. Returns {name: value}."""
    wanted = [n.upper() for n in names]
    got = {}
    deadline = clock() + timeout
    next_send = 0.0
    while clock() < deadline and len(got) < len(wanted):
        now = clock()
        if now >= next_send:
            for n in wanted:
                if n not in got:
                    mav.mav.param_request_read_send(mav.target_system, mav.target_component, n.encode("utf-8"), -1)
            next_send = now + resend_s
        msg = mav.recv_match(type="PARAM_VALUE", blocking=True, timeout=0.3)
        if msg is None:
            continue
        pid = param_id(msg)
        if pid in wanted:
            got[pid] = float(msg.param_value)
    return got


def connect(conn, timeout):
    from pymavlink import mavutil
    conn_str = parse_connection(conn)
    if not conn_str:
        raise RuntimeError("Connection string required")
    mav = open_mavlink(mavutil, conn_str)
    hb = mav.wait_heartbeat(timeout=timeout)
    if hb is None:
        raise RuntimeError(no_heartbeat_message())
    return mav, hb, mavutil


def cmd_detect(args):
    mav, hb, _ = connect(args.connection, args.timeout)
    # The required pair first, quickly; the SERVOn_FUNCTION sweep tolerates absent outputs.
    params = collect_params(mav, DETECTION_PARAMS, timeout=max(4.0, args.timeout))
    missing = [n for n in DETECTION_PARAMS if n not in params]
    if "FRAME_CLASS" not in params:
        emit({"success": False, "error": "FRAME_CLASS could not be read (not an ArduPilot multirotor, or the link drops PARAM_VALUE)", "params": params}, 1)
    emit({
        "success": True,
        "params": params,
        "missing": missing,
        "mavType": int(getattr(hb, "type", -1)),
        "autopilot": int(getattr(hb, "autopilot", -1)),
        "armed": is_armed(hb),
    })


def validate_upload_args(name, remote_dir, data):
    if not SCRIPT_NAME_RE.match(name or ""):
        raise ValueError("script name must be letters, digits, _ or - and end in .lua")
    if remote_dir is not None and not REMOTE_DIR_RE.match(remote_dir):  # no "." at all, so no ".."
        raise ValueError("remote directory must be a plain path")
    if not data or len(data) > MAX_SCRIPT_BYTES:
        raise ValueError(f"script must be 1-{MAX_SCRIPT_BYTES} bytes")


def cmd_upload_script(args):
    try:
        with open(args.file, "rb") as fh:
            data = fh.read(MAX_SCRIPT_BYTES + 1)
        validate_upload_args(args.name, args.remote_dir, data)
    except (OSError, ValueError) as e:
        emit({"success": False, "error": str(e)}, 2)
    try:
        from pymavlink.mavftp import MAVFTP
    except Exception as e:  # pragma: no cover - depends on the installed pymavlink
        emit({"success": False, "error": "this pymavlink has no mavftp module (needs pymavlink >= 2.4.42)", "details": str(e)}, 2)
    mav, hb, _ = connect(args.connection, args.timeout)
    if is_armed(hb):
        emit({"success": False, "error": "vehicle is armed: scripts are only uploaded disarmed"}, 1)
    import logging
    logging.disable(logging.CRITICAL)  # mavftp logs progress to stderr
    ftp = MAVFTP(mav, mav.target_system, mav.target_component)

    remote_dir = args.remote_dir
    if remote_dir is None:
        listing = ftp.cmd_list(["/APM"])
        remote_dir = "/APM/scripts" if listing.error_code == 0 else "/scripts"
    remote_dir = "/" + remote_dir.strip("/")
    mk = ftp.cmd_mkdir([remote_dir])  # fails harmlessly when it exists
    remote = f"{remote_dir}/{args.name}"
    ret = ftp.cmd_put([args.file, remote])
    if ret.error_code == 0:
        ret = ftp.process_ftp_reply("CreateFile", timeout=max(10.0, args.timeout * 3))
    if ret.error_code != 0:
        emit({"success": False, "error": f"MAVFTP upload to {remote} failed (code {int(ret.error_code)})", "mkdir": int(mk.error_code)}, 1)
    back = ftp.read(remote, len(data))
    verified = back is not None and bytes(back[: len(data)]) == data
    if not verified:
        emit({"success": False, "error": f"uploaded {remote} but the read-back did not match", "remotePath": remote}, 1)
    emit({"success": True, "remotePath": remote, "bytes": len(data), "verified": True})


def main():
    p = argparse.ArgumentParser()
    sub = p.add_subparsers(dest="cmd", required=True)
    d = sub.add_parser("detect")
    d.add_argument("--connection", required=True)
    d.add_argument("--timeout", type=float, default=8.0)
    d.set_defaults(fn=cmd_detect)
    u = sub.add_parser("upload-script")
    u.add_argument("--connection", required=True)
    u.add_argument("--file", required=True)
    u.add_argument("--name", required=True)
    u.add_argument("--remote-dir", default=None)
    u.add_argument("--timeout", type=float, default=8.0)
    u.set_defaults(fn=cmd_upload_script)
    args = p.parse_args()
    try:
        args.fn(args)
    except SystemExit:
        raise
    except Exception as e:
        emit({"success": False, "error": str(e)}, 1)


if __name__ == "__main__":
    main()
