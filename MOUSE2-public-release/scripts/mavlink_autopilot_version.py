#!/usr/bin/env python3
"""Ask a flight controller for AUTOPILOT_VERSION (HAL firmware detection).

Used by `mavlink_inspector.py --firmware`. The request is
MAV_CMD_REQUEST_MESSAGE (512) for message 148; a vehicle that refuses that
command, or does not answer it in half the time allowed, is asked with the
older MAV_CMD_REQUEST_AUTOPILOT_CAPABILITIES (520). A vehicle that answers
neither gives no version: the caller reports "not-answered" and nothing is
assumed. Only an AUTOPILOT_VERSION from the system the request went to counts.
"""
import time

MAVLINK_MSG_ID_AUTOPILOT_VERSION = 148
MAV_CMD_REQUEST_MESSAGE = 512
MAV_CMD_REQUEST_AUTOPILOT_CAPABILITIES = 520
# MAV_RESULT values that mean "will not answer this command".
REFUSED_RESULTS = {1, 2, 3, 4}  # TEMPORARILY_REJECTED, DENIED, UNSUPPORTED, FAILED

FIRMWARE_VERSION_TYPES = {0: "dev", 64: "alpha", 128: "beta", 192: "rc", 255: "official"}


def decode_sw_version(raw):
    """flight_sw_version -> ("major.minor.patch", type name), or (None, None) for 0 / not a number."""
    try:
        v = int(raw)
    except (TypeError, ValueError):
        return None, None
    if v <= 0:
        return None, None
    major, minor, patch, vtype = (v >> 24) & 0xFF, (v >> 16) & 0xFF, (v >> 8) & 0xFF, v & 0xFF
    name = FIRMWARE_VERSION_TYPES.get(vtype)
    if name is None:
        # Between the named values (e.g. 193 = rc build 1): name it after the one below.
        below = [k for k in FIRMWARE_VERSION_TYPES if k <= vtype]
        name = FIRMWARE_VERSION_TYPES[max(below)] if below else None
    return f"{major}.{minor}.{patch}", name


MAV_AUTOPILOT_PX4 = 12


def decode_custom_version(raw, autopilot=None):
    """flight_custom_version (8 bytes): the git hash. ArduPilot sends it as text, others as bytes.

    PX4 copies a little-endian uint64 whose top 5 bytes are the start of the
    git hash, and puts its vendor version in the low 3 bytes
    (mavlink_main.cpp, AUTOPILOT_VERSION): the hash is bytes 7..3, read
    backwards ("935addf1d6" for commit 935addf...)."""
    if raw is None:
        return None
    try:
        data = bytes(int(b) & 0xFF for b in raw)
    except (TypeError, ValueError):
        return None
    if not any(data):
        return None
    if autopilot is not None and int(autopilot) == MAV_AUTOPILOT_PX4 and len(data) == 8:
        git = data[3:][::-1]
        return git.hex() if any(git) else None
    stripped = data.rstrip(b"\x00")
    if stripped and all(chr(b) in "0123456789abcdefABCDEF" for b in stripped):
        return stripped.decode("ascii").lower()
    return data.hex()


def autopilot_version_dict(msg, request, autopilot=None):
    version, vtype = decode_sw_version(getattr(msg, "flight_sw_version", 0))
    num = lambda name: int(getattr(msg, name)) if getattr(msg, name, None) is not None else None  # noqa: E731
    return {
        "version": version,
        "versionType": vtype,
        "flightSwVersion": num("flight_sw_version"),
        "customVersion": decode_custom_version(getattr(msg, "flight_custom_version", None), autopilot),
        "boardVersion": num("board_version"),
        "vendorId": num("vendor_id"),
        "productId": num("product_id"),
        "capabilities": num("capabilities"),
        "request": request,
    }


def _send(mav, command, p1):
    mav.mav.command_long_send(mav.target_system, mav.target_component, command, 0, p1, 0, 0, 0, 0, 0, 0)


def _wait(mav, command, until, clock):
    """AUTOPILOT_VERSION from the target, "refused" on a refusing COMMAND_ACK for `command`, or None at `until`."""
    while clock() < until:
        msg = mav.recv_match(type=["AUTOPILOT_VERSION", "COMMAND_ACK"], blocking=True, timeout=min(0.5, max(0.05, until - clock())))
        if msg is None:
            continue
        src = msg.get_srcSystem() if hasattr(msg, "get_srcSystem") else None
        if src is not None and mav.target_system and src != mav.target_system:
            continue
        mtype = msg.get_type()
        if mtype == "AUTOPILOT_VERSION":
            return msg
        if mtype == "COMMAND_ACK" and int(getattr(msg, "command", -1)) == command and int(getattr(msg, "result", 0)) in REFUSED_RESULTS:
            return "refused"
    return None


def request_autopilot_version(mav, timeout, clock=time.time, autopilot=None):
    """Returns (dict or None, status). status: "ok", "no-version" or "not-answered"."""
    timeout = max(0.5, float(timeout))
    start = clock()
    first = _wait_after_send(mav, MAV_CMD_REQUEST_MESSAGE, MAVLINK_MSG_ID_AUTOPILOT_VERSION, start + timeout / 2.0, clock)
    request = "request_message"
    if first is None or first == "refused":
        first = _wait_after_send(mav, MAV_CMD_REQUEST_AUTOPILOT_CAPABILITIES, 1, start + timeout, clock)
        request = "request_autopilot_capabilities"
    if first is None or first == "refused":
        return None, "not-answered"
    info = autopilot_version_dict(first, request, autopilot)
    return info, ("ok" if info["version"] else "no-version")


def _wait_after_send(mav, command, p1, until, clock):
    _send(mav, command, p1)
    return _wait(mav, command, until, clock)
