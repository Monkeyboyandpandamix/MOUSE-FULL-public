"""Key rotation and removal logic in scripts/mavlink_signing.py (RI-S9b).

A simulated vehicle stands in for pymavlink and the flight controller: it
holds a key (or none), signs its heartbeats with it, enforces signing on this
link, and accepts SETUP_SIGNING only when it is signed with its current key
(or it has none) and it is disarmed. No pymavlink, hardware or real keys.

Run: python3 -m unittest discover -s tests/python
"""
import io
import json
import os
import pathlib
import subprocess
import sys
import unittest
from contextlib import redirect_stdout
from unittest import mock

SCRIPTS = pathlib.Path(__file__).resolve().parents[2] / "scripts"
sys.path.insert(0, str(SCRIPTS))
import mavlink_signing as ms  # noqa: E402

T = 0.15  # seconds; the fake answers at once, so timeouts only bound the silent cases


class Msg:
    """As pymavlink delivers it: `_signed` only when the signature was checked
    with our key; the frame's own MAVLink2 signed flag in the message buffer."""

    def __init__(self, mtype, signed, base_mode=0, type_=2, authenticated=None):
        self._type = mtype
        self._signed = signed if authenticated is None else authenticated
        self._frame_signed = signed
        self.base_mode = base_mode
        self.type = type_

    def get_type(self):
        return self._type

    def get_msgbuf(self):
        return bytearray([0xFD, 9, 0x01 if self._frame_signed else 0x00, 0])


class Signing:
    timestamp = 0


class Proto:
    def __init__(self, conn):
        self.conn = conn
        self.signing = Signing()

    def send(self, *a, **k):
        pass

    def setup_signing_send(self, target_system, target_component, key, ts):
        self.conn.vehicle.on_setup(bytes(key), self.conn.key)

    def param_request_read_send(self, *a):
        self.conn.vehicle.on_request(self.conn.key)


class Vehicle:
    def __init__(self, key=None, armed=False, ignore_setup=False, silent_after_setup=False, mute_requests=False):
        self.key = key
        self.armed = armed
        self.ignore_setup = ignore_setup
        self.silent_after_setup = silent_after_setup
        self.mute_requests = mute_requests
        self.silent = False
        self.pending_param = False
        self.setups = 0

    def accepts(self, signer):
        return self.key is None or signer == self.key

    def on_setup(self, key, signer):
        self.setups += 1
        if self.armed or self.ignore_setup or not self.accepts(signer):
            return
        self.key = None if key == bytes(32) else key
        if self.silent_after_setup:
            self.silent = True

    def on_request(self, signer):
        if self.accepts(signer) and not self.mute_requests:
            self.pending_param = True


class Conn:
    """What mavutil.mavlink_connection returns, wired to a Vehicle."""

    def __init__(self, vehicle):
        self.vehicle = vehicle
        self.key = None
        self.mav = Proto(self)
        self.target_system = 1
        self.target_component = 1
        self.closed = False

    def setup_signing(self, key, sign_outgoing=True, allow_unsigned_callback=None, link_id=None, initial_timestamp=None):
        self.key = key

    def disable_signing(self):
        self.key = None

    def recv_match(self, type=None, blocking=True, timeout=None):
        v = self.vehicle
        if v.silent:
            return None
        if type == "PARAM_VALUE":
            if not v.pending_param:
                return None
            v.pending_param = False
            msg = Msg("PARAM_VALUE", v.key is not None, authenticated=v.key is not None and self.key == v.key)
        else:
            msg = Msg("HEARTBEAT", v.key is not None, base_mode=128 if v.armed else 0,
                      authenticated=v.key is not None and self.key == v.key)
        if self.key is not None and (v.key is None or v.key != self.key):
            raise Exception("Invalid signature")  # what pymavlink does with a key set
        return msg

    def close(self):
        self.closed = True


K1 = bytes(range(32))
K2 = bytes(range(1, 33))


class RotateTests(unittest.TestCase):
    def rotate(self, vehicle, old, new):
        return ms.do_rotate(Conn(vehicle), old, new, T, {"sent": False})

    def test_first_provisioning_of_an_unsigned_vehicle(self):
        v = Vehicle()
        r = self.rotate(v, None, K1)
        self.assertTrue(r["success"], r)
        self.assertEqual(r["holds"], "new")
        self.assertEqual(v.key, K1)

    def test_rotation_is_signed_with_the_old_key(self):
        v = Vehicle(key=K1)
        r = self.rotate(v, K1, K2)
        self.assertEqual((r["success"], r["holds"]), (True, "new"))
        self.assertEqual(v.key, K2)

    def test_unsigned_setup_is_ignored_by_a_signing_vehicle(self):
        # The server has no key for it, but it signs: nothing must be claimed.
        v = Vehicle(key=K1)
        r = self.rotate(v, None, K2)
        self.assertFalse(r["success"])
        self.assertEqual(v.key, K1)
        self.assertEqual(r["holds"], "old")
        self.assertIn("does not have", r["error"])

    def test_wrong_current_key_sends_nothing(self):
        v = Vehicle(key=K1)
        r = self.rotate(v, K2, bytes(31) + b"\x01")
        self.assertEqual((r["success"], r["holds"], r.get("changed")), (False, "old", False))
        self.assertEqual(v.setups, 0)

    def test_armed_vehicle_is_refused_before_sending(self):
        v = Vehicle(key=K1, armed=True)
        r = self.rotate(v, K1, K2)
        self.assertEqual((r["success"], r["holds"]), (False, "old"))
        self.assertIn("armed", r["error"])
        self.assertEqual(v.setups, 0)

    def test_vehicle_that_ignores_the_new_key_still_holds_the_old(self):
        v = Vehicle(key=K1, ignore_setup=True)
        r = self.rotate(v, K1, K2)
        self.assertEqual((r["success"], r["holds"]), (False, "old"))
        self.assertEqual(v.key, K1)

    def test_vehicle_that_goes_silent_is_unknown(self):
        v = Vehicle(key=K1, silent_after_setup=True)
        r = self.rotate(v, K1, K2)
        self.assertEqual((r["success"], r["holds"]), (False, "unknown"))

    def test_new_key_heard_but_requests_unanswered_still_reports_new(self):
        v = Vehicle(key=K1, mute_requests=True)
        r = self.rotate(v, K1, K2)
        self.assertEqual((r["success"], r["holds"], r["confirmed"]), (False, "new", False))


class DisableTests(unittest.TestCase):
    def test_disable_signed_with_the_current_key(self):
        v = Vehicle(key=K1)
        r = ms.do_disable(Conn(v), K1, T, {"sent": False})
        self.assertEqual((r["success"], r["holds"]), (True, "none"))
        self.assertIsNone(v.key)

    def test_disable_with_the_wrong_key_keeps_it(self):
        v = Vehicle(key=K1)
        r = ms.do_disable(Conn(v), K2, T, {"sent": False})
        self.assertFalse(r["success"])
        self.assertEqual(v.key, K1)

    def test_unsigned_disable_on_a_vehicle_that_ignores_it_is_not_success(self):
        # PX4 v1.18 (and the spec) ignore an unsigned all-zero key while a key is set. Its heartbeats
        # stay signed; read without a key they are not "authenticated", which used to count as "unsigned".
        v = Vehicle(key=K1)
        v.accepts = lambda signer: signer == v.key
        r = ms.do_disable(Conn(v), None, T, {"sent": False})
        self.assertFalse(r["success"], r)
        self.assertEqual(v.key, K1)

    def test_probe_sees_a_signed_frame_without_a_key(self):
        self.assertTrue(ms.frame_signed(Msg("HEARTBEAT", True, authenticated=False)))
        self.assertFalse(ms.frame_signed(Msg("HEARTBEAT", False)))

    def test_disable_refused_while_armed(self):
        v = Vehicle(key=K1, armed=True)
        r = ms.do_disable(Conn(v), K1, T, {"sent": False})
        self.assertFalse(r["success"])
        self.assertEqual(v.setups, 0)


class FakeMavutil:
    def __init__(self, vehicle):
        self.vehicle = vehicle

    def mavlink20(self):
        return True

    def mavlink_connection(self, conn_str, autoreconnect=False):
        return Conn(self.vehicle)


class MainTests(unittest.TestCase):
    def run_main(self, vehicle, argv, env):
        fake = mock.MagicMock()
        fake.mavutil = FakeMavutil(vehicle)
        out = io.StringIO()
        with mock.patch.dict(sys.modules, {"pymavlink": fake, "pymavlink.mavutil": fake.mavutil}), \
                mock.patch.dict(os.environ, env, clear=False), \
                mock.patch.object(sys, "argv", ["mavlink_signing.py", *argv]), redirect_stdout(out):
            for k in (ms.SIGNING_KEY_ENV, ms.NEW_KEY_ENV):
                if k not in env:
                    os.environ.pop(k, None)
            code = ms.main()
        return code, out.getvalue()

    def test_rotate_output_is_one_json_object_without_keys(self):
        v = Vehicle(key=K1)
        code, out = self.run_main(
            v, ["--connection", "tcp:127.0.0.1:5763", "--action", "rotate", "--timeout", str(T)],
            {ms.SIGNING_KEY_ENV: K1.hex(), ms.NEW_KEY_ENV: K2.hex()},
        )
        self.assertEqual(code, 0)
        result = json.loads(out)
        self.assertEqual(result["holds"], "new")
        for k in (K1, K2):
            self.assertNotIn(k.hex(), out)
            self.assertNotIn(k.hex().upper(), out)

    def test_rotate_needs_the_new_key_and_refuses_the_same_key(self):
        _, out = self.run_main(Vehicle(), ["--connection", "tcp:127.0.0.1:5763", "--action", "rotate"], {})
        self.assertIn(ms.NEW_KEY_ENV, json.loads(out)["error"])
        _, out = self.run_main(Vehicle(key=K1), ["--connection", "tcp:127.0.0.1:5763", "--action", "rotate"],
                               {ms.SIGNING_KEY_ENV: K1.hex(), ms.NEW_KEY_ENV: K1.hex()})
        self.assertIn("is the current key", json.loads(out)["error"])

    def test_probe(self):
        _, out = self.run_main(Vehicle(key=K1), ["--connection", "tcp:127.0.0.1:5763", "--action", "probe", "--timeout", str(T)], {})
        self.assertEqual(json.loads(out), {"success": True, "action": "probe", "heard": True, "signed": True})

    def test_keys_are_never_taken_from_the_command_line(self):
        # argparse has no option that could carry a key.
        proc = subprocess.run([sys.executable, str(SCRIPTS / "mavlink_signing.py"), "--help"], capture_output=True, text=True)
        self.assertNotIn("--key", proc.stdout)


if __name__ == "__main__":
    unittest.main()
