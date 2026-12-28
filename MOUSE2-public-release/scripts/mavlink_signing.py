#!/usr/bin/env python3
"""Provision, rotate, check or remove the MAVLink2 signing key on a vehicle (RI-S9b).

    MOUSE_MAVLINK_SIGNING_KEY=... python3 scripts/mavlink_signing.py --connection <link> --action setup
    MOUSE_MAVLINK_SIGNING_KEY=<current> MOUSE_MAVLINK_SIGNING_NEW_KEY=<new> \\
        python3 scripts/mavlink_signing.py --connection <link> --action rotate
    MOUSE_MAVLINK_SIGNING_KEY=... python3 scripts/mavlink_signing.py --connection <link> --action status
    [MOUSE_MAVLINK_SIGNING_KEY=<current>] python3 scripts/mavlink_signing.py --connection <link> --action disable
    python3 scripts/mavlink_signing.py --connection <link> --action probe

Keys are read from the environment only, never from the command line, so they
do not show up in process listings or shell history. The server's key store
(server/mavlinkSigningStore.ts) runs `rotate` and `disable` this way; `setup`
is the original one-key CLI step.

  setup    send MOUSE_MAVLINK_SIGNING_KEY to the vehicle unsigned (USB, or a
           vehicle that does not sign yet) and confirm it signs with it.
  rotate   sign with MOUSE_MAVLINK_SIGNING_KEY (when set: the key the vehicle
           holds now) and install MOUSE_MAVLINK_SIGNING_NEW_KEY. Succeeds only
           when the vehicle then signs with the new key AND answers a request
           signed with it. Reports which key the vehicle holds afterwards
           ("holds": new, old or unknown) so the caller never drops a key the
           vehicle still uses.
  status   does the vehicle sign with MOUSE_MAVLINK_SIGNING_KEY?
  disable  send an all-zero key (signing off), signed with
           MOUSE_MAVLINK_SIGNING_KEY when set, and confirm the vehicle stops
           signing.
  probe    listen without a key: is the vehicle heard, and are its messages signed?

SETUP_SIGNING carries the key in clear text: provision over USB or another
private link. ArduPilot refuses it while armed (so does this script), stores the
key across reboots and always accepts unsigned messages on its first channel
(USB on flight controllers, tcp:5760 in SITL), which is also how a lost key is
recovered (--action disable over USB).

PX4 v1.18 and later (spec-compliant signing, MAV_SIGN_CFG removed) take the
same messages, so the same flow works (verified in PX4 v1.18 SITL,
tests/sitl/test_sitl_px4_signing.py), with two differences: PX4 enforces the
key on every link, USB included, and turns signing off only for an all-zero
key that is itself signed. A PX4 whose key is lost cannot be reset over MAVLink;
delete mavlink/mavlink-signing-key.bin on its SD card. PX4 before v1.18 used
MAV_SIGN_CFG and accepted SETUP_SIGNING on USB only; not tested.

Prints one JSON object (never a key). Exit code 0 on success.
"""
import argparse
import json
import os
import sys
import time

from mavlink_common import (
    LINK_ID_COMMANDS,
    SIGNING_KEY_ENV,
    apply_signing,
    catch_up_px4_signing_clock,
    is_armed,
    parse_connection,
    signing_key_from_env,
    signing_timestamp,
)

NEW_KEY_ENV = "MOUSE_MAVLINK_SIGNING_NEW_KEY"
GCS_TYPE = 6  # MAV_TYPE_GCS


MAVLINK_IFLAG_SIGNED = 0x01


def frame_signed(msg) -> bool:
    """Does the frame carry a signature, whatever key we hold?

    pymavlink's `_signed` means "signature checked and good", so with no key
    set it is False even for a signed frame. Reading it as "the vehicle does
    not sign" let `disable` report success while the vehicle still enforced
    its key (seen against PX4 v1.18 SITL: an unsigned disable, which PX4
    ignores, was reported as done). The MAVLink2 incompat_flags bit is the
    frame's own answer."""
    try:
        buf = msg.get_msgbuf()
    except Exception:
        buf = None
    if buf is not None and len(buf) > 2 and buf[0] == 0xFD:
        return bool(buf[2] & MAVLINK_IFLAG_SIGNED)
    return bool(getattr(msg, "_signed", False))


def wait_heartbeat_where(mav, timeout: float, signed):
    """A HEARTBEAT from the vehicle (None: any), or None. `signed` True: one that
    passed signature checking with our key (authenticated); False: one whose
    frame is not signed at all.

    With a key set, pymavlink only returns messages that passed signature
    checking and raises on the rest, so a signed match is an authenticated one.
    """
    start = time.time()
    deadline = start + timeout
    caught_up = False
    while time.time() < deadline:
        if signed and not caught_up and time.time() - start > 2.0 and deadline - time.time() > 1.0:
            # A PX4 that lags the wall clock: see mavlink_common.catch_up_px4_signing_clock.
            caught_up = True
            catch_up_px4_signing_clock(mav, min(3.0, deadline - time.time() - 0.5))
        try:
            msg = mav.recv_match(type="HEARTBEAT", blocking=True, timeout=max(0.1, min(0.5, deadline - time.time())))
        except Exception:
            continue  # unsigned or badly signed while a key is set
        if msg is None or getattr(msg, "type", None) == GCS_TYPE:
            continue  # another ground station's heartbeat, not the vehicle's
        if signed is None:
            return msg
        if signed and bool(getattr(msg, "_signed", False)):
            return msg
        if not signed and not frame_signed(msg):
            return msg
    return None


def wait_signed_heartbeat(mav, timeout: float):
    """A HEARTBEAT that passed signature checking, or None."""
    return wait_heartbeat_where(mav, timeout, True)


def request_answered(mav, timeout: float, tries: int = 3) -> bool:
    """Send PARAM_REQUEST_READ (index 0) and wait for the PARAM_VALUE.

    Sent with whatever signing `mav` has, so on a link where the vehicle
    enforces signing an answer proves it accepted our signature. ArduPilot and
    PX4 both answer index 0.
    """
    per_try = max(0.5, timeout / tries)
    for _ in range(tries):
        try:
            mav.mav.param_request_read_send(mav.target_system, mav.target_component or 1, b"", 0)
        except Exception:
            return False
        deadline = time.time() + per_try
        while time.time() < deadline:
            try:
                msg = mav.recv_match(type="PARAM_VALUE", blocking=True, timeout=max(0.1, deadline - time.time()))
            except Exception:
                continue
            if msg is not None:
                return True
    return False


def send_setup_signing(mav, key: bytes, initial_timestamp: int) -> None:
    mav.mav.setup_signing_send(mav.target_system, mav.target_component or 1, list(key), initial_timestamp)


def use_key(mav, key, state: dict) -> None:
    """Switch the signing key of an open connection (None: no signing)."""
    if key is None:
        mav.disable_signing()
        return
    if not state.get("wrapped"):
        apply_signing(mav, key, LINK_ID_COMMANDS)
        state["wrapped"] = True
    else:
        mav.setup_signing(key, sign_outgoing=True, allow_unsigned_callback=None, link_id=LINK_ID_COMMANDS)


def new_key_from_env(env=None):
    raw = str((env if env is not None else os.environ).get(NEW_KEY_ENV, "") or "").strip()
    if not raw:
        return None
    return signing_key_from_env({SIGNING_KEY_ENV: raw})


def first_heartbeat(mav, key, timeout: float):
    """The vehicle's heartbeat: authenticated when we hold a key, any otherwise."""
    return wait_heartbeat_where(mav, timeout, None if key is None else True)


def do_rotate(mav, old, new, timeout: float, state: dict) -> dict:
    use_key(mav, old, state)
    hb = first_heartbeat(mav, old, timeout)
    if hb is None:
        hint = "signed with the current key" if old is not None else "(the vehicle may already sign with a key this server does not have)"
        return {"success": False, "action": "rotate", "holds": "old", "changed": False,
                "error": f"No heartbeat {hint}; nothing was sent"}
    if is_armed(hb):
        return {"success": False, "action": "rotate", "holds": "old", "changed": False,
                "error": "Vehicle is armed; disarm before changing the signing key"}

    state["sent"] = True
    send_setup_signing(mav, new, signing_timestamp())

    use_key(mav, new, state)
    heard = wait_signed_heartbeat(mav, timeout) is not None
    accepted = heard and request_answered(mav, timeout)
    if accepted:
        return {"success": True, "action": "rotate", "holds": "new", "confirmed": True,
                "message": "The vehicle signs with the new key and accepts commands signed with it"}
    if heard:
        # It holds the new key (its heartbeats are signed with it) but did not
        # answer: the old key is useless now, so the caller must switch anyway.
        return {"success": False, "action": "rotate", "holds": "new", "confirmed": False,
                "error": "The vehicle signs with the new key but did not answer a signed request"}

    # Not seen with the new key: is it still on the old one?
    use_key(mav, old, state)
    if old is not None:
        still_old = wait_signed_heartbeat(mav, timeout) is not None
    else:
        hb2 = wait_heartbeat_where(mav, timeout, None)
        still_old = False
        if hb2 is not None and not frame_signed(hb2):
            still_old = True  # unsigned as before
        elif hb2 is not None:
            # It signs. Late with the new key, or still with a key this server never had?
            use_key(mav, new, state)
            if wait_signed_heartbeat(mav, timeout) is not None:
                return {"success": False, "action": "rotate", "holds": "new", "confirmed": False,
                        "error": "The vehicle took the new key late and did not answer a signed request in time"}
            if frame_signed(hb):
                return {"success": False, "action": "rotate", "holds": "old", "confirmed": False,
                        "error": "The vehicle signs with a key this server does not have and refused the new one; "
                                 "provision it over USB, or turn signing off there (--action disable)"}
    if still_old:
        return {"success": False, "action": "rotate", "holds": "old", "confirmed": False,
                "error": "The vehicle did not take the new key (it still uses the old one)"}
    return {"success": False, "action": "rotate", "holds": "unknown", "confirmed": False,
            "error": "The vehicle was not heard with either key after SETUP_SIGNING"}


def do_disable(mav, current, timeout: float, state: dict) -> dict:
    use_key(mav, current, state)
    hb = first_heartbeat(mav, current, timeout)
    if hb is None:
        return {"success": False, "action": "disable", "holds": "old", "error": "No heartbeat received; nothing was sent"}
    if is_armed(hb):
        return {"success": False, "action": "disable", "holds": "old",
                "error": "Vehicle is armed; disarm before changing the signing key"}
    # All-zero key and timestamp: ArduPilot turns signing off.
    state["sent"] = True
    send_setup_signing(mav, bytes(32), 0)
    use_key(mav, None, state)
    if wait_heartbeat_where(mav, timeout, False) is not None:
        return {"success": True, "action": "disable", "holds": "none", "confirmed": True,
                "message": "The vehicle no longer signs"}
    if current is not None:
        use_key(mav, current, state)
        if wait_signed_heartbeat(mav, timeout) is not None:
            return {"success": False, "action": "disable", "holds": "old",
                    "error": "The vehicle still signs with the current key"}
    return {"success": False, "action": "disable", "holds": "unknown", "error": "No heartbeat after the disable request"}


def run(args) -> dict:
    from pymavlink import mavutil

    conn_str = parse_connection(args.connection)
    if not conn_str:
        raise RuntimeError("Connection string required")

    current = signing_key_from_env()
    new = new_key_from_env()
    if args.action in ("setup", "status") and current is None:
        raise RuntimeError(f"Set {SIGNING_KEY_ENV} first")
    if args.action == "rotate":
        if new is None:
            raise RuntimeError(f"Set {NEW_KEY_ENV} first")
        if current is not None and new == current:
            raise RuntimeError("The new key is the current key")

    # SETUP_SIGNING only exists in MAVLink2.
    if not mavutil.mavlink20():
        os.environ["MAVLINK20"] = "1"
        mavutil.set_dialect(mavutil.current_dialect)
    mav = mavutil.mavlink_connection(conn_str, autoreconnect=False)
    try:
        if args.action == "status":
            apply_signing(mav, current, LINK_ID_COMMANDS)
            hb = wait_signed_heartbeat(mav, args.timeout)
            return {
                "success": True,
                "action": "status",
                "signedWithKey": hb is not None,
                "message": "Vehicle signs with this key" if hb else "No heartbeat signed with this key",
            }
        if args.action == "probe":
            # Listen without a key: is the vehicle there, and does it sign?
            hb = wait_heartbeat_where(mav, args.timeout, None)
            return {
                "success": hb is not None,
                "action": "probe",
                "heard": hb is not None,
                "signed": frame_signed(hb) if hb is not None else None,
            }
        if args.action in ("rotate", "disable"):
            state = {"sent": False}
            try:
                if args.action == "rotate":
                    return do_rotate(mav, current, new, args.timeout, state)
                return do_disable(mav, current, args.timeout, state)
            except Exception as e:
                # Before SETUP_SIGNING went out the vehicle is unchanged; after, nobody knows.
                return {"success": False, "action": args.action, "holds": "unknown" if state["sent"] else "old",
                        "error": str(e)}

        # setup: the original CLI step (unsigned SETUP_SIGNING).
        hb = mav.wait_heartbeat(timeout=args.timeout)
        if hb is None:
            raise RuntimeError("No heartbeat received")
        if is_armed(hb):
            raise RuntimeError("Vehicle is armed; disarm before changing the signing key")
        send_setup_signing(mav, current, signing_timestamp())
        # SETUP_SIGNING has no ACK: confirm the vehicle now signs with our key.
        apply_signing(mav, current, LINK_ID_COMMANDS)
        confirmed = wait_signed_heartbeat(mav, args.timeout) is not None
        return {
            "success": confirmed,
            "action": "setup",
            "confirmed": confirmed,
            "message": "Vehicle now signs with this key" if confirmed else "No signed heartbeat after SETUP_SIGNING",
        }
    finally:
        try:
            mav.close()
        except Exception:
            pass


def main() -> int:
    parser = argparse.ArgumentParser(description="MAVLink2 signing key provisioning")
    parser.add_argument("--connection", required=True)
    parser.add_argument("--action", choices=["setup", "rotate", "status", "disable", "probe"], required=True)
    parser.add_argument("--timeout", type=float, default=8.0)
    args = parser.parse_args()
    try:
        result = run(args)
    except Exception as e:
        result = {"success": False, "error": str(e)}
    print(json.dumps(result))
    return 0 if result.get("success") else 1


if __name__ == "__main__":
    sys.exit(main())
