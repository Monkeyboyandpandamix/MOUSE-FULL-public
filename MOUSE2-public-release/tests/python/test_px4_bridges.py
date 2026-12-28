"""Bridge fixes found by running the HAL contract against PX4 v1.18 SITL (no pymavlink, no hardware).

- mavlink_params.py: PX4 sends integer parameters byte-wise and refuses a
  REAL32 write to an INT32 parameter; ArduPilot casts (unchanged).
- mavlink_mission.py: the download acks the last item (PX4 otherwise answers
  the next upload "Busy"); PX4 refuses CONDITION_CHANGE_ALT before anything is sent.
- mavlink_fence.py / mavlink_rally.py: refused on PX4 before anything is sent.
- mavlink_autopilot_version.py: PX4's git hash in flight_custom_version.
"""
import io
import json
import pathlib
import struct
import sys
import unittest
from contextlib import redirect_stdout
from types import SimpleNamespace
from unittest import mock

SCRIPTS = pathlib.Path(__file__).resolve().parents[2] / "scripts"
sys.path.insert(0, str(SCRIPTS))

import mavlink_autopilot_version as av  # noqa: E402
import mavlink_common as common  # noqa: E402
import mavlink_fence as fence  # noqa: E402
import mavlink_mission as mission  # noqa: E402
import mavlink_params as params  # noqa: E402
import mavlink_rally as rally  # noqa: E402

ML = SimpleNamespace(MAV_PARAM_TYPE_INT32=6, MAV_PARAM_TYPE_REAL32=9, MAV_MISSION_TYPE_MISSION=0)
MAVUTIL = SimpleNamespace(mavlink=ML)


def as_bytewise(i):
    return struct.unpack("<f", struct.pack("<i", i))[0]


class ParamLink:
    """A vehicle holding {name: (value, MAV_PARAM_TYPE)} that answers like PX4 (byte-wise ints,
    refuses a type mismatch) or like ArduPilot (casts, accepts REAL32)."""

    def __init__(self, store, autopilot):
        self.store = dict(store)
        self.mouse_autopilot = autopilot
        self.target_system = 1
        self.target_component = 1
        self.mav = self
        self.inbox = []
        self.sets = []

    def _value_msg(self, name):
        value, ptype = self.store[name]
        wire = as_bytewise(int(value)) if self.mouse_autopilot == 12 and 1 <= ptype <= 6 else float(value)
        return SimpleNamespace(param_id=name, param_value=wire, param_type=ptype, param_count=len(self.store),
                               get_type=lambda: "PARAM_VALUE")

    def param_request_read_send(self, ts, tc, name, idx):
        name = name.decode()
        if name in self.store:
            self.inbox.append(self._value_msg(name))

    def param_request_list_send(self, ts, tc):
        self.inbox.extend(self._value_msg(n) for n in self.store)

    def param_set_send(self, ts, tc, name, value, ptype):
        name = name.decode()
        self.sets.append((name, value, ptype))
        if name not in self.store:
            return
        cur_type = self.store[name][1]
        if self.mouse_autopilot == 12:
            if (cur_type == 6) != (ptype == 6):
                return  # PX4: "param types mismatch", answered with PARAM_ERROR, no PARAM_VALUE
            stored = struct.unpack("<i", struct.pack("<f", value))[0] if ptype == 6 else value
        else:
            stored = value
        self.store[name] = (stored, cur_type)
        self.inbox.append(self._value_msg(name))

    def recv_match(self, type=None, blocking=True, timeout=None):
        return self.inbox.pop(0) if self.inbox else None


def run(fn, link, **kw):
    args = SimpleNamespace(connection="udpin:0.0.0.0:1", timeout=0.3, param_type=None, **kw)
    out = io.StringIO()
    with mock.patch.object(params, "require_mavutil", return_value=MAVUTIL), \
         mock.patch.object(params, "connect_mav", return_value=link), redirect_stdout(out):
        try:
            fn(args)
        except SystemExit:
            pass
    return json.loads(out.getvalue().strip().splitlines()[-1])


class Px4ParamTests(unittest.TestCase):
    STORE = {"COM_DL_LOSS_T": (10, 6), "NAV_DLL_ACT": (0, 6), "NAV_ACC_RAD": (10.0, 9)}

    def test_px4_integer_read_is_decoded(self):
        link = ParamLink(self.STORE, 12)
        r = run(params.cmd_get, link, name="COM_DL_LOSS_T")
        self.assertEqual(r["value"], 10.0, "byte-wise 10 is 1.4e-44 if read as a float")
        lst = run(params.cmd_list, link)
        self.assertEqual({p["name"]: p["value"] for p in lst["params"]}, {"COM_DL_LOSS_T": 10.0, "NAV_DLL_ACT": 0.0, "NAV_ACC_RAD": 10.0})

    def test_px4_integer_write_uses_the_parameters_type(self):
        link = ParamLink(self.STORE, 12)
        r = run(params.cmd_set, link, name="NAV_DLL_ACT", value="2")
        self.assertTrue(r["success"], r)
        self.assertEqual(r["value"], 2.0)
        self.assertEqual(link.store["NAV_DLL_ACT"], (2, 6))
        self.assertEqual(link.sets[-1][2], 6, "sent as INT32")
        r = run(params.cmd_set, link, name="NAV_ACC_RAD", value="3.5")
        self.assertEqual((r["value"], link.sets[-1][2]), (3.5, 9))

    def test_px4_unknown_parameter_is_not_written(self):
        link = ParamLink(self.STORE, 12)
        r = run(params.cmd_set, link, name="NO_SUCH", value="1")
        self.assertFalse(r["success"])
        self.assertEqual(link.sets, [], "nothing sent for a parameter the vehicle does not have")

    def test_ardupilot_path_unchanged(self):
        link = ParamLink({"FENCE_MARGIN": (2.0, 4), "FS_GCS_ENABLE": (1.0, 2)}, 3)
        r = run(params.cmd_set, link, name="FS_GCS_ENABLE", value="3")
        self.assertEqual((r["value"], link.sets), (3.0, [("FS_GCS_ENABLE", 3.0, 9)]), "REAL32, cast, no read first")
        self.assertEqual(run(params.cmd_get, link, name="FENCE_MARGIN")["value"], 2.0)

    def test_import_runs_no_shell(self):
        # Parameter names come from the imported file; they must never reach a shell.
        payload = io.StringIO(json.dumps({"params": {"X;touch /tmp/pwned": 1}}))
        calls = []
        with mock.patch.object(params.subprocess, "run", side_effect=lambda argv, **kw: calls.append(argv) or SimpleNamespace(returncode=1)), \
             mock.patch.object(sys, "stdin", payload), redirect_stdout(io.StringIO()):
            params.cmd_import(SimpleNamespace(connection="udpin:0.0.0.0:1", file=None, timeout=1.0))
        self.assertEqual(len(calls), 1)
        self.assertIsInstance(calls[0], list)
        self.assertIn("X;TOUCH /TMP/PWNED", calls[0], "passed as one argument")


class MissionDownloadAckTests(unittest.TestCase):
    def link(self, autopilot, items, missing=()):
        sent = []
        script = [SimpleNamespace(count=len(items), get_type=lambda: "MISSION_COUNT")]

        class L:
            target_system = 1
            target_component = 1
            mouse_autopilot = autopilot

            def __init__(self):
                self.mav = self

            def mission_request_list_send(self, *a):
                pass

            def mission_request_int_send(self, ts, tc, seq, mt):
                if seq not in missing:
                    script.append(items[seq])

            def mission_ack_send(self, *a):
                sent.append(a)

            def recv_match(self, type=None, blocking=True, timeout=None):
                return script.pop(0) if script else None
        return L(), sent

    def item(self, seq):
        return SimpleNamespace(seq=seq, x=473977420 + seq, y=85455940, z=30.0, frame=3, command=16,
                               param1=0, param2=0, param3=0, param4=0, current=0, autocontinue=1,
                               get_type=lambda: "MISSION_ITEM_INT")

    def download(self, link):
        out = io.StringIO()
        ml = SimpleNamespace(MAV_MISSION_TYPE_MISSION=0, MAV_FRAME_GLOBAL=0, MAV_FRAME_GLOBAL_TERRAIN_ALT=10,
                             MAV_CMD_NAV_WAYPOINT=16)
        with mock.patch.object(mission, "require_mavutil", return_value=SimpleNamespace(mavlink=ml)), \
             mock.patch.object(mission, "connect_mav", return_value=link), \
             mock.patch.object(mission, "command_to_action", return_value="flythrough"), redirect_stdout(out):
            try:
                mission.cmd_download(SimpleNamespace(connection="x", timeout=0.5))
            except SystemExit:
                pass
        return json.loads(out.getvalue())

    def test_complete_download_is_acked(self):
        link, sent = self.link(12, [self.item(0), self.item(1)])
        r = self.download(link)
        self.assertTrue(r["success"])
        self.assertEqual(sent, [(1, 1, 0, 0)], "MISSION_ACK ACCEPTED for the mission type")

    def test_incomplete_download_is_cancelled_and_still_refused(self):
        link, sent = self.link(12, [self.item(0), self.item(1)], missing=(1,))
        r = self.download(link)
        self.assertFalse(r["success"])
        self.assertEqual(sent, [(1, 1, mission.MAV_MISSION_OPERATION_CANCELLED, 0)])

    def test_px4_refuses_change_altitude_offline(self):
        wps = [{"lat": 47.3977, "lng": 8.5456, "altitude": 30, "action": "flythrough"},
               {"action": "condition_change_alt", "actionParams": {"rateMps": 1, "targetAltM": 40}}]
        with self.assertRaisesRegex(ValueError, "PX4 does not support 'change altitude'"):
            mission.build_mission_items(mission.offline_mavutil(), wps, ardupilot=False, px4=True)
        mission.build_mission_items(mission.offline_mavutil(), wps, ardupilot=False)  # generic: unchanged


class FenceRallyPx4Tests(unittest.TestCase):
    def test_refused_before_anything_is_sent(self):
        for mod, what in ((fence, "Geofence"), (rally, "Rally points")):
            sent = []
            link = SimpleNamespace(wait_heartbeat=lambda timeout: SimpleNamespace(autopilot=12),
                                   mav=SimpleNamespace(param_set_send=lambda *a: sent.append(a),
                                                       param_request_read_send=lambda *a: sent.append(a)))
            with mock.patch.object(common, "open_mavlink", return_value=link):
                with self.assertRaisesRegex(RuntimeError, f"{what}: not supported on PX4"):
                    mod.connect_mav(SimpleNamespace(), "udpin:0.0.0.0:1", 1.0)
            self.assertEqual(sent, [])

    def test_ardupilot_not_refused(self):
        self.assertIsNone(common.legacy_fence_rally_refusal(3, "Geofence"))
        self.assertIsNone(common.legacy_fence_rally_refusal(None, "Geofence"))


class SetModeTests(unittest.TestCase):
    def test_px4_mode_tuple_is_spread(self):
        import mavlink_vehicle_control as vc
        calls = []
        mav = SimpleNamespace(set_mode=lambda *a: calls.append(a))
        vc.send_set_mode(mav, (157, 4, 3))  # PX4 AUTO.LOITER (Hold), as pymavlink's px4_map gives it
        vc.send_set_mode(mav, 17)  # ArduCopter BRAKE: unchanged
        self.assertEqual(calls, [(157, 4, 3), (17,)])
        self.assertEqual(vc.expected_custom_mode((157, 4, 3)), (4 << 16) | (3 << 24))


class SigningClockCatchUpTests(unittest.TestCase):
    """PX4 v1.18 does not keep its signing timestamp current; bridges send one signed TIMESYNC."""

    def link(self, autopilot, signed=True):
        sent, keys_seen = [], []
        signing = SimpleNamespace(secret_key=b"k" * 32)

        def recv_match(**kw):
            keys_seen.append(signing.secret_key)
            buf = bytearray([0xFD, 9, 0x01 if signed else 0, 0])
            return SimpleNamespace(autopilot=autopilot, get_msgbuf=lambda: buf)
        mav = SimpleNamespace(mav=SimpleNamespace(signing=signing, timesync_send=lambda *a: sent.append(a)),
                              recv_match=recv_match)
        return mav, sent, keys_seen, signing

    def test_px4_gets_a_signed_timesync_and_the_key_is_restored(self):
        mav, sent, keys_seen, signing = self.link(12)
        self.assertTrue(common.catch_up_px4_signing_clock(mav, 0.5))
        self.assertEqual(len(sent), 1)
        self.assertEqual(sent[0][0], 0, "a TIMESYNC request (tc1 = 0)")
        self.assertEqual(keys_seen, [None], "read with checking off")
        self.assertEqual(signing.secret_key, b"k" * 32, "key restored before sending")

    def test_nothing_sent_to_ardupilot_or_unsigned_links(self):
        for ap, signed in ((3, True), (12, False)):
            mav, sent, _, signing = self.link(ap, signed)
            self.assertFalse(common.catch_up_px4_signing_clock(mav, 0.3))
            self.assertEqual(sent, [])
            self.assertEqual(signing.secret_key, b"k" * 32)

    def test_wait_heartbeat_unchanged_when_a_heartbeat_comes(self):
        calls = []
        mav = SimpleNamespace(wait_heartbeat=lambda blocking=True, timeout=None: calls.append(timeout) or "HB",
                              setup_signing=lambda *a, **k: None,
                              mav=SimpleNamespace(send=lambda *a, **k: None, signing=SimpleNamespace(timestamp=0)))
        common.apply_signing(mav, b"k" * 32, 0)
        with mock.patch.object(common, "catch_up_px4_signing_clock") as catch_up:
            self.assertEqual(mav.wait_heartbeat(timeout=8), "HB")
        catch_up.assert_not_called()
        self.assertEqual(calls, [2.0])


class Px4CustomVersionTests(unittest.TestCase):
    def test_px4_git_hash(self):
        # As PX4 v1.18.0 SITL (commit 935addf...) sent it: vendor bytes 0-2, hash bytes 7..3.
        raw = bytes.fromhex("000000d6f1dd5a93")
        self.assertEqual(av.decode_custom_version(list(raw), autopilot=12), "935addf1d6")
        self.assertEqual(av.decode_custom_version(list(raw)), "000000d6f1dd5a93", "without the autopilot: raw hex, as before")
        self.assertIsNone(av.decode_custom_version([1, 2, 3, 0, 0, 0, 0, 0], autopilot=12), "vendor bytes only: no hash")
        self.assertEqual(av.decode_custom_version(list(b"d9c5097c"), autopilot=3), "d9c5097c")


if __name__ == "__main__":
    unittest.main()
