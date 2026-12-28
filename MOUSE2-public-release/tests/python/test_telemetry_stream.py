"""Unit tests for scripts/mavlink_telemetry_stream.py message handling."""
import importlib.util
import pathlib
import unittest
from types import SimpleNamespace

SCRIPT = pathlib.Path(__file__).resolve().parents[2] / "scripts" / "mavlink_telemetry_stream.py"
spec = importlib.util.spec_from_file_location("telemetry_stream", SCRIPT)
ts = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ts)


def msg(kind, src=(1, 1), **kw):
    m = SimpleNamespace(**kw)
    m.get_type = lambda: kind
    m.get_srcSystem = lambda: src[0]
    m.get_srcComponent = lambda: src[1]
    return m


class StreamTests(unittest.TestCase):
    def test_no_row_before_position(self):
        self.assertIsNone(ts.build_row({}, 0.0))

    def test_row_fields_and_units(self):
        mav = SimpleNamespace(target_system=1, flightmode="LOITER")
        st = {}
        ts.handle(msg("GLOBAL_POSITION_INT", lat=-353632610, lon=1491652300, alt=599070, relative_alt=15004, vz=-120, hdg=27000), st, mav, 10.0)
        ts.handle(msg("ATTITUDE", roll=-0.1832, pitch=0.0, yaw=-1.5708), st, mav, 10.0)
        ts.handle(msg("VFR_HUD", groundspeed=3.5, airspeed=4.0), st, mav, 10.0)
        ts.handle(msg("HEARTBEAT", autopilot=3, base_mode=128 | 1), st, mav, 10.0)
        row = ts.build_row(st, 10.25)
        self.assertAlmostEqual(row["latitude"], -35.363261)
        self.assertAlmostEqual(row["relativeAltitude"], 15.004)
        self.assertAlmostEqual(row["altitude"], 599.07)
        self.assertAlmostEqual(row["verticalSpeed"], 1.2)  # vz is down-positive
        self.assertAlmostEqual(row["roll"], -10.496, places=2)
        self.assertAlmostEqual(row["yaw"], 270.0, places=1)
        self.assertEqual(row["heading"], 270.0)
        self.assertTrue(row["armed"])
        self.assertEqual(row["flightMode"], "LOITER")
        self.assertEqual(row["ageMs"], 250)

    def test_gimbal_heartbeat_does_not_set_armed(self):
        mav = SimpleNamespace(target_system=1, flightmode="LOITER")
        st = {}
        ts.handle(msg("HEARTBEAT", src=(1, 154), autopilot=8, base_mode=128), st, mav, 1.0)
        self.assertNotIn("armed", st)


if __name__ == "__main__":
    unittest.main()


class GcsHeartbeatTests(unittest.TestCase):
    def test_gcs_heartbeat_identifies_a_ground_station(self):
        sent = []
        mav = SimpleNamespace(mav=SimpleNamespace(heartbeat_send=lambda *a: sent.append(a)))
        ts.send_gcs_heartbeat(mav)
        self.assertEqual(len(sent), 1)
        mav_type, autopilot, base_mode, custom_mode, system_status = sent[0]
        self.assertEqual(mav_type, 6)  # MAV_TYPE_GCS: ArduPilot's GCS failsafe counts it
        self.assertEqual(autopilot, 8)  # MAV_AUTOPILOT_INVALID: not mistaken for a flight controller
        self.assertEqual((base_mode, custom_mode), (0, 0))
        self.assertEqual(system_status, 4)  # MAV_STATE_ACTIVE

    def test_heartbeat_is_on_by_default_and_can_be_turned_off(self):
        src = SCRIPT.read_text()
        self.assertIn("--no-gcs-heartbeat", src)
        self.assertIn("if not args.no_gcs_heartbeat and now >= next_gcs_hb", src)
class StrictJsonTests(unittest.TestCase):
    """PX4 sends NaN for fields it does not have (e.g. VFR_HUD airspeed on a
    multicopter). json.dumps wrote them as bare NaN, which is not JSON: the
    server's JSON.parse rejected every row and the server stream counted 0
    rows against PX4 v1.18 SITL."""

    def emitted(self, obj):
        import io, json
        from contextlib import redirect_stdout
        out = io.StringIO()
        with redirect_stdout(out):
            ts.emit(obj)

        def refuse(name):
            raise ValueError(f"non-JSON constant {name}")
        return json.loads(out.getvalue(), parse_constant=refuse)

    def test_non_finite_numbers_become_null(self):
        state = {}
        now = 100.0
        ts.handle(msg("GLOBAL_POSITION_INT", lat=473977431, lon=85455940, alt=489400, relative_alt=15000,
                      vz=0, hdg=65535), state, SimpleNamespace(target_system=1), now)
        ts.handle(msg("VFR_HUD", groundspeed=float("nan"), airspeed=float("nan")), state, SimpleNamespace(target_system=1), now)
        row = self.emitted(ts.build_row(state, now))
        self.assertAlmostEqual(row["latitude"], 47.3977431)
        self.assertIsNone(row["airSpeed"])
        self.assertIsNone(row["groundSpeed"])
        self.assertIsNone(self.emitted({"type": "telemetry", "x": float("inf"), "n": [float("-inf"), 1]})["x"])
