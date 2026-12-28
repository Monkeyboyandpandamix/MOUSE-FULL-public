"""Owner decisions of 2026-12-08 (no pymavlink, no hardware).

A: the telemetry stream's motors row carries the flight mode and autopilot the
   server's critical-motor auto-LAND decides on (scripts/mavlink_telemetry_stream.py).
B: follow video loss -> hover, RTL after --video-lost-rtl-s (start body / CLI plumbing;
   the timer itself is in test_follow_controller.py VideoLostTimerTest).
C: PX4 COM_OBL_RC_ACT -> Hold on one click: offboard_loss_fix, the INT32 encoding,
   and set_offboard_loss_hold against a fake link (disarmed only, read back).
"""
import contextlib
import importlib.util
import io
import pathlib
import struct
import sys
import unittest
from types import SimpleNamespace

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))
sys.path.insert(0, str(ROOT / "scripts" / "companion"))

from follow import vehicle_px4 as vp  # noqa: E402
from follow.app import args_from_start_body, build_parser  # noqa: E402


def _load(name, file):
    spec = importlib.util.spec_from_file_location(name, ROOT / "scripts" / file)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


ts = _load("telemetry_stream_dec08", "mavlink_telemetry_stream.py")


def msg(kind, src=(1, 1), **kw):
    m = SimpleNamespace(**kw)
    m.get_type = lambda: kind
    m.get_srcSystem = lambda: src[0]
    return m


class MotorRowModeTests(unittest.TestCase):
    def test_mode_autopilot_and_age_in_the_motors_row(self):
        st = {}
        mav = SimpleNamespace(target_system=1, flightmode="GUIDED")
        ts.handle(msg("SERVO_OUTPUT_RAW", port=0, **{f"servo{i}_raw": 1500 for i in range(1, 17)}), st, mav, 1.0)
        self.assertNotIn("flightMode", ts.build_motors_row(st, 1.0), "no mode before a heartbeat")
        ts.handle(msg("HEARTBEAT", autopilot=3, base_mode=128), st, mav, 1.0)
        row = ts.build_motors_row(st, 1.5)
        self.assertEqual((row["flightMode"], row["autopilot"], row["modeAgeMs"]), ("GUIDED", "ardupilot", 500))
        mav.flightmode = "OFFBOARD"
        ts.handle(msg("HEARTBEAT", autopilot=12, base_mode=128), st, mav, 2.0)
        self.assertEqual(ts.build_motors_row(st, 2.0)["autopilot"], "px4")
        # a GCS heartbeat (autopilot 8) changes nothing
        mav.flightmode = "STABILIZE"
        ts.handle(msg("HEARTBEAT", autopilot=8, base_mode=0), st, mav, 3.0)
        row = ts.build_motors_row(st, 3.0)
        self.assertEqual((row["flightMode"], row["modeAgeMs"]), ("OFFBOARD", 1000))


class VideoLostPlumbingTests(unittest.TestCase):
    def test_cli_default_and_range(self):
        p = build_parser()
        a = p.parse_args(["run", "--connection", "tcp:127.0.0.1:5760"])
        self.assertEqual(a.video_lost_rtl_s, 300.0)
        self.assertEqual(p.parse_args(["run", "--connection", "x", "--video-lost-rtl-s", "15"]).video_lost_rtl_s, 15.0)
        for bad in ("1", "4000"):
            with self.assertRaises(SystemExit), contextlib.redirect_stderr(io.StringIO()):
                p.parse_args(["run", "--connection", "x", "--video-lost-rtl-s", bad])

    def test_companion_start_body(self):
        a = args_from_start_body({"videoLostRtlS": 42}, "tcp:127.0.0.1:5760", None)
        self.assertEqual(a.video_lost_rtl_s, 42.0)
        with self.assertRaises(ValueError):
            args_from_start_body({"videoLostRtlS": 2}, "tcp:127.0.0.1:5760", None)


class FakeParamLink:
    """Answers HEARTBEAT, PARAM_REQUEST_READ and PARAM_SET like PX4 (INT32 byte-wise)."""

    def __init__(self, autopilot=12, armed=False, value=0, accept=True):
        self.target_system, self.target_component = 1, 1
        self.autopilot, self.armed, self.value, self.accept = autopilot, armed, value, accept
        self.queue = []
        self.sets = []
        self.mav = SimpleNamespace(param_request_read_send=self._read, param_set_send=self._set)
        self.t = 0.0

    def clock(self):
        return self.t

    def _pv(self):
        enc = struct.unpack("<f", struct.pack("<i", self.value))[0]
        return msg("PARAM_VALUE", param_id=b"COM_OBL_RC_ACT", param_value=enc, param_type=6)

    def _read(self, _sys, _comp, name, _idx):
        if name == b"COM_OBL_RC_ACT":
            self.queue.append(self._pv())

    def _set(self, _sys, _comp, name, value, ptype):
        self.sets.append((name, value, ptype))
        if self.accept and ptype == vp.MAV_PARAM_TYPE_INT32:
            self.value = struct.unpack("<i", struct.pack("<f", value))[0]
        self.queue.append(self._pv())

    def recv_match(self, type=None, blocking=True, timeout=0.5):  # noqa: A002 - pymavlink's name
        self.t += 0.1
        if type == "HEARTBEAT":
            return msg("HEARTBEAT", autopilot=self.autopilot, base_mode=128 if self.armed else 0)
        for i, m in enumerate(self.queue):
            if m.get_type() == type:
                return self.queue.pop(i)
        return None


class OffboardLossHoldTests(unittest.TestCase):
    def test_hold_is_px4s_value_5(self):
        # PX4 v1.18 commander_params.yaml COM_OBL_RC_ACT "5: Hold mode"; failsafe.h Hold_mode = 5
        self.assertEqual(vp.OFFBOARD_LOSS_HOLD, 5)
        self.assertEqual(vp.OFFBOARD_LOSS_ACTION_NAMES[5], "Hold")

    def test_fix_offered_only_for_the_offboard_loss_refusal(self):
        self.assertEqual(vp.offboard_loss_fix({"COM_OBL_RC_ACT": 0}),
                         {"param": "COM_OBL_RC_ACT", "current": 0, "currentName": "Position mode", "fixValue": 5, "fixName": "Hold"})
        for ok in (3, 4, 5):
            self.assertIsNone(vp.offboard_loss_fix({"COM_OBL_RC_ACT": ok}))
        self.assertIsNone(vp.offboard_loss_fix({}), "unreadable: nothing to offer")

    def test_int32_encoding_round_trips(self):
        self.assertEqual(vp.decode_param(vp.encode_int_param(5), 6), 5.0)

    def test_sets_hold_on_a_disarmed_px4_and_reads_back(self):
        link = FakeParamLink(value=0)
        r = vp.set_offboard_loss_hold(link, link.clock)
        self.assertEqual(r, {"success": True, "previous": 0, "value": 5, "valueName": "Hold", "changed": True})
        self.assertEqual(len(link.sets), 1)
        self.assertEqual(link.sets[0][2], vp.MAV_PARAM_TYPE_INT32)

    def test_already_hold_is_not_written(self):
        link = FakeParamLink(value=5)
        r = vp.set_offboard_loss_hold(link, link.clock)
        self.assertTrue(r["success"])
        self.assertFalse(r["changed"])
        self.assertEqual(link.sets, [])

    def test_refused_when_armed_or_not_px4(self):
        for link, err in ((FakeParamLink(armed=True), "armed"), (FakeParamLink(autopilot=3), "not a PX4")):
            r = vp.set_offboard_loss_hold(link, link.clock)
            self.assertFalse(r["success"])
            self.assertIn(err, r["error"])
            self.assertEqual(link.sets, [], "nothing written")

    def test_failed_read_back_is_a_failure(self):
        link = FakeParamLink(value=0, accept=False)
        r = vp.set_offboard_loss_hold(link, link.clock)
        self.assertFalse(r["success"])
        self.assertIn("read back", r["error"])

    def test_preflight_error_carries_the_fix(self):
        e = vp.Px4PreflightError("PX4: x", vp.offboard_loss_fix({"COM_OBL_RC_ACT": 0}))
        self.assertIsInstance(e, RuntimeError)
        self.assertEqual(e.fix["fixValue"], 5)


if __name__ == "__main__":
    unittest.main()
