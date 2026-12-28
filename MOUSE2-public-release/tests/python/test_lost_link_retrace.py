"""Lost-link route retrace bridges (no pymavlink link, no hardware).

scripts/mavlink_retrace_mission.py: raw item comparison (frames, NaN params,
ArduPilot's home at seq 0), refusal of commands a mission must never carry.
scripts/mavlink_params.py: PX4 integer parameters travel byte-wise; before this
fix every PX4 integer parameter set by the server (e.g. NAV_DLL_ACT) was sent
as REAL32 and ignored by PX4 (found in PX4 SITL, 2026-12-09).
"""
import math
import pathlib
import struct
import sys
import unittest
from types import SimpleNamespace

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))

import mavlink_params as mp  # noqa: E402
import mavlink_retrace_mission as rm  # noqa: E402


def raw(command=16, frame=3, params=(0, 0, 0, 0), x=-353632611, y=1491652300, z=80.0):
    return {"seq": 0, "frame": frame, "command": command, "params": list(params), "x": x, "y": y, "z": z, "autocontinue": 1}


class RawItemCompare(unittest.TestCase):
    def test_equal_with_float32_rounding_and_int_frames(self):
        self.assertTrue(rm.item_equal(raw(z=80.0), raw(z=80.0000001)))
        self.assertTrue(rm.item_equal(raw(frame=6), raw(frame=3)), "MISSION_ITEM_INT frame 6 is stored as 3")
        self.assertFalse(rm.item_equal(raw(), raw(x=-353632612)), "lat/lng are compared exactly")
        self.assertFalse(rm.item_equal(raw(), raw(command=17)))
        self.assertFalse(rm.item_equal(raw(params=(0, 18, -1, 0)), raw(params=(1, 18, -1, 0))))

    def test_nan_params_travel_as_null(self):
        self.assertTrue(rm.item_equal(raw(params=(0, 0, 0, None)), raw(params=(0, 0, 0, None))))
        self.assertFalse(rm.item_equal(raw(params=(0, 0, 0, None)), raw(params=(0, 0, 0, 0))))
        self.assertIsNone(rm._f(float("nan")))
        self.assertTrue(math.isnan(rm._nan(None)))

    def test_mission_compare_skips_ardupilot_home(self):
        a = [raw(x=1, y=1), raw()]
        b = [raw(x=2, y=2), raw()]
        self.assertIsNone(rm.missions_equal(a, b, ardupilot=True))
        self.assertEqual(rm.missions_equal(a, b, ardupilot=False), "item 0 differs")
        self.assertIn("items where", rm.missions_equal(a, b[:1], ardupilot=True))

    def test_check_items_refuses_forbidden_commands_and_renumbers(self):
        with self.assertRaises(ValueError):
            rm.check_items([raw(), raw(command=185)])  # DO_FLIGHTTERMINATION
        with self.assertRaises(ValueError):
            rm.check_items([])
        with self.assertRaises(ValueError):
            rm.check_items([raw(params=(0, 0, 0))])
        out = rm.check_items([raw(), raw(command=188, frame=0, x=0, y=0, z=0.0), raw(params=(0, 0, 0, None))])
        self.assertEqual([it["seq"] for it in out], [0, 1, 2])
        self.assertEqual([it["current"] for it in out], [1, 0, 0])
        self.assertTrue(math.isnan(out[2]["params"][3]))


class Px4ParamEncoding(unittest.TestCase):
    def setUp(self):
        self.px4 = SimpleNamespace(mouse_autopilot=12)
        self.ardupilot = SimpleNamespace(mouse_autopilot=3)

    def test_px4_integers_are_bytewise(self):
        enc = mp.encode_value(self.px4, 2, 6)  # INT32
        self.assertEqual(struct.unpack("<i", struct.pack("<f", enc))[0], 2)
        self.assertEqual(mp.decode_value(self.px4, enc, 6), 2.0)
        self.assertEqual(mp.decode_value(self.px4, mp.encode_value(self.px4, -1, 6), 6), -1.0)

    def test_px4_floats_and_ardupilot_untouched(self):
        self.assertAlmostEqual(mp.encode_value(self.px4, 0.5, 9), 0.5)  # REAL32
        self.assertEqual(mp.encode_value(self.ardupilot, 2, 6), 2.0)
        self.assertEqual(mp.decode_value(self.ardupilot, 2.0, 6), 2.0)


if __name__ == "__main__":
    unittest.main()
