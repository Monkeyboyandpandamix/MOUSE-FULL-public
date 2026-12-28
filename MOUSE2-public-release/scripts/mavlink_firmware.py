#!/usr/bin/env python3
import argparse
import json
import os
import shlex
import subprocess
import sys
import time
from typing import Optional, Tuple

MAV_MODE_FLAG_SAFETY_ARMED = 128
MAV_AUTOPILOT_INVALID = 8
FLASH_TIMEOUT_S = float(os.environ.get("MOUSE_FIRMWARE_TIMEOUT_S", "600"))
RECOVER_TIMEOUT_S = 120.0


def parse_connection(conn: str) -> Tuple[str, str]:
    conn = (conn or "").strip()
    if not conn:
        return "", ""
    if conn.startswith("serial:"):
        parts = conn.split(":")
        if len(parts) >= 3:
            return parts[1], parts[2] or "115200"
    if conn.startswith("/dev/") or conn.upper().startswith("COM"):
        return conn, "115200"
    return conn, "115200"


def run_with_template(template: str, firmware_path: str, port: str, baud: str, timeout: float = FLASH_TIMEOUT_S):
    cmd = (
        template.replace("{file}", shlex.quote(firmware_path))
        .replace("{port}", shlex.quote(port))
        .replace("{baud}", shlex.quote(str(baud)))
    )
    try:
        proc = subprocess.run(cmd, shell=True, capture_output=True, text=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        # Without a limit a hung uploader kept the server's firmware state "busy"
        # until it restarted.
        return 124, "", f"Uploader did not finish within {int(timeout)} s"
    return proc.returncode, proc.stdout, proc.stderr


def armed_state(port: str, baud: str, timeout: float = 3.0, mavutil=None, clock=time.monotonic) -> Optional[bool]:
    """True/False from the autopilot's HEARTBEAT, or None if none is heard.

    Flashing and bootloader recovery reboot the flight controller. They are
    refused while it reports itself armed. A board already in its bootloader
    sends no heartbeat (None), so recovery of a bricked board still works.
    """
    if mavutil is None:
        try:
            from pymavlink import mavutil as _mavutil  # type: ignore
        except Exception:
            return None
        mavutil = _mavutil
    try:
        mav = mavutil.mavlink_connection(port, baud=int(baud or 115200), autoreconnect=False)
    except Exception:
        return None
    try:
        deadline = clock() + timeout
        while clock() < deadline:
            hb = mav.recv_match(type="HEARTBEAT", blocking=True, timeout=max(0.05, deadline - clock()))
            if hb is None:
                continue
            if int(getattr(hb, "autopilot", MAV_AUTOPILOT_INVALID)) == MAV_AUTOPILOT_INVALID:
                continue  # a GCS, camera or gimbal, not the flight controller
            return bool(int(getattr(hb, "base_mode", 0)) & MAV_MODE_FLAG_SAFETY_ARMED)
        return None
    finally:
        try:
            mav.close()
        except Exception:
            pass


def refuse_if_armed(port: str, baud: str, action: str, **kw) -> bool:
    if armed_state(port, baud, **kw) is True:
        print(json.dumps({"success": False, "error": f"Vehicle is armed: disarm it before {action}"}))
        return True
    return False


def cmd_flash(args):
    firmware = args.file
    if not os.path.exists(firmware):
        print(json.dumps({"success": False, "error": f"Firmware file not found: {firmware}"}))
        sys.exit(1)

    port, baud = parse_connection(args.connection)
    if not port:
        print(json.dumps({"success": False, "error": "Serial connection is required for firmware flashing"}))
        sys.exit(1)

    # Must be explicitly configured for real hardware flashing.
    template = os.environ.get("MOUSE_FIRMWARE_UPLOADER", "").strip()
    if not template:
        print(
            json.dumps(
                {
                    "success": False,
                    "error": "MOUSE_FIRMWARE_UPLOADER is not configured. Set a real uploader command template.",
                    "example": "python3 /path/to/uploader.py --port {port} --baud-bootloader {baud} {file}",
                }
            )
        )
        sys.exit(1)

    if refuse_if_armed(port, baud, "flashing firmware"):
        sys.exit(1)

    rc, out, err = run_with_template(template, firmware, port, baud)
    if rc != 0:
        print(json.dumps({"success": False, "error": "Firmware upload failed", "stdout": out[-2000:], "stderr": err[-2000:]}))
        sys.exit(1)

    print(json.dumps({"success": True, "message": "Firmware uploaded", "stdout": out[-2000:]}))


def cmd_recover(args):
    port, baud = parse_connection(args.connection)
    if not port:
        print(json.dumps({"success": False, "error": "Serial connection is required for bootloader recovery"}))
        sys.exit(1)

    template = os.environ.get("MOUSE_BOOTLOADER_RECOVERY_CMD", "").strip()
    if not template:
        print(
            json.dumps(
                {
                    "success": False,
                    "error": "MOUSE_BOOTLOADER_RECOVERY_CMD is not configured.",
                    "example": "python3 /path/to/uploader.py --port {port} --baud-bootloader {baud} --identify",
                }
            )
        )
        sys.exit(1)

    if refuse_if_armed(port, baud, "bootloader recovery"):
        sys.exit(1)

    rc, out, err = run_with_template(template, "", port, baud, timeout=RECOVER_TIMEOUT_S)
    if rc != 0:
        print(json.dumps({"success": False, "error": "Bootloader recovery failed", "stdout": out[-2000:], "stderr": err[-2000:]}))
        sys.exit(1)

    print(json.dumps({"success": True, "message": "Bootloader recovery command completed", "stdout": out[-2000:]}))


def main():
    p = argparse.ArgumentParser()
    sub = p.add_subparsers(dest="cmd", required=True)

    f = sub.add_parser("flash")
    f.add_argument("--connection", required=True)
    f.add_argument("--file", required=True)
    f.set_defaults(fn=cmd_flash)

    r = sub.add_parser("recover")
    r.add_argument("--connection", required=True)
    r.set_defaults(fn=cmd_recover)

    args = p.parse_args()
    args.fn(args)


if __name__ == "__main__":
    main()

