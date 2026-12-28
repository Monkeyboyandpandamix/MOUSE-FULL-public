"""Motor-health inputs of scripts/mavlink_telemetry_stream.py and the airframe bridge (scripts/mavlink_airframe.py)."""
import importlib.util
import pathlib
import sys
import unittest
from types import SimpleNamespace

SCRIPTS = pathlib.Path(__file__).resolve().parents[2] / "scripts"
sys.path.insert(0, str(SCRIPTS))


def load(name, file):
    spec = importlib.util.spec_from_file_location(name, SCRIPTS / file)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


ts = load("telemetry_stream_m", "mavlink_telemetry_stream.py")
af = load("mavlink_airframe_m", "mavlink_airframe.py")


def msg(kind, src=(1, 1), **kw):
    m = SimpleNamespace(**kw)
    m.get_type = lambda: kind
    m.get_srcSystem = lambda: src[0]
    return m


MAV = SimpleNamespace(target_system=1, flightmode="LOITER")


class MotorRowTests(unittest.TestCase):
    def test_no_motor_row_before_servo_output(self):
        self.assertIsNone(ts.build_motors_row({}, 0.0))

    def test_servo_outputs_both_ports_and_trailing_zeros_trimmed(self):
        st = {}
        raw = {f"servo{i}_raw": 1100 + i for i in range(1, 17)}
        raw.update({"servo7_raw": 0, "servo8_raw": 0, **{f"servo{i}_raw": 0 for i in range(9, 17)}})
        ts.handle(msg("SERVO_OUTPUT_RAW", port=0, **raw), st, MAV, 1.0)
        ts.handle(msg("SERVO_OUTPUT_RAW", port=1, **{f"servo{i}_raw": (1500 if i == 1 else 0) for i in range(1, 17)}), st, MAV, 1.0)
        ts.handle(msg("HEARTBEAT", autopilot=3, base_mode=128), st, MAV, 1.0)
        ts.handle(msg("VFR_HUD", groundspeed=0, airspeed=0, throttle=55), st, MAV, 1.0)
        row = ts.build_motors_row(st, 1.25)
        self.assertEqual(row["type"], "motors")
        self.assertEqual(row["servo"][:6], [1101, 1102, 1103, 1104, 1105, 1106])
        self.assertEqual(len(row["servo"]), 17, "output 17 (port 1, servo1) kept, zeros after it trimmed")
        self.assertEqual(row["servo"][16], 1500)
        self.assertTrue(row["armed"])
        self.assertEqual(row["throttle"], 55)
        self.assertEqual(row["ageMs"], 250)

    def test_motor_row_carries_attitude_and_fresh_climb_rate(self):
        st = {}
        ts.handle(msg("SERVO_OUTPUT_RAW", port=0, **{f"servo{i}_raw": 1500 for i in range(1, 17)}), st, MAV, 1.0)
        row = ts.build_motors_row(st, 1.0)
        self.assertNotIn("roll", row, "no attitude before ATTITUDE")
        self.assertNotIn("climb", row)
        ts.handle(msg("ATTITUDE", roll=0.5, pitch=-0.25, yaw=0.0), st, MAV, 1.0)
        ts.handle(msg("GLOBAL_POSITION_INT", lat=0, lon=0, alt=0, relative_alt=10000, vz=150, hdg=0), st, MAV, 1.0)
        row = ts.build_motors_row(st, 1.5)
        self.assertAlmostEqual(row["roll"], 28.6479, places=3)
        self.assertAlmostEqual(row["pitch"], -14.3239, places=3)
        self.assertEqual(row["climb"], -1.5, "vz is down-positive; climb is up-positive")
        self.assertNotIn("climb", ts.build_motors_row(st, 4.0), "a position older than 2 s gives no climb rate")

    def test_esc_telemetry_groups_indexed_by_output(self):
        st = {}
        z = [0, 0, 0, 0]
        ts.handle(msg("ESC_TELEMETRY_5_TO_8", rpm=[6000, 0, 0, 0], temperature=[40, 0, 0, 0], voltage=[1610, 0, 0, 0],
                      current=[1250, 0, 0, 0], totalcurrent=z, count=[10, 0, 0, 0]), st, MAV, 2.0)
        ts.handle(msg("SERVO_OUTPUT_RAW", port=0, **{f"servo{i}_raw": 1500 for i in range(1, 9)}), st, MAV, 2.0)
        row = ts.build_motors_row(st, 2.5)
        self.assertEqual(list(row["esc"].keys()), ["4"], "ESC 5 is index 4 (output 5); empty slots skipped")
        e = row["esc"]["4"]
        self.assertEqual((e["rpm"], e["temp"], e["voltage"], e["current"], e["ageMs"]), (6000, 40, 16.1, 12.5, 500))

    def test_frame_params_collected_then_sent_once(self):
        st = {}
        for name, v in (("FRAME_CLASS", 2.0), ("FRAME_TYPE", 1.0), ("SERVO1_FUNCTION", 33.0), ("BATT_MONITOR", 4.0)):
            ts.handle(msg("PARAM_VALUE", param_id=name.encode(), param_value=v), st, MAV, 0.5)
        self.assertIsNone(ts.frame_row(st, 1.0, 0.0), "waits for the rest")
        row = ts.frame_row(st, ts.FRAME_PARAMS_WAIT_S + 0.1, 0.0)
        self.assertEqual(row, {"type": "frame", "params": {"FRAME_CLASS": 2.0, "FRAME_TYPE": 1.0, "SERVO1_FUNCTION": 33.0}})
        self.assertIsNone(ts.frame_row(st, 100.0, 0.0), "sent once")

    def test_statustext_queued_for_the_server(self):
        st = {}
        ts.handle(msg("STATUSTEXT", severity=0, text=b"Potential Thrust Loss (3)\x00\x00"), st, MAV, 0.0)
        self.assertEqual(st["statustext"], [{"type": "statustext", "severity": 0, "text": "Potential Thrust Loss (3)"}])


class FakeParamLink:
    """Answers PARAM_REQUEST_READ for the names it knows, once per request."""

    def __init__(self, values):
        self.values = values
        self.queue = []
        self.requests = 0
        self.target_system = self.target_component = 1
        self.mav = SimpleNamespace(param_request_read_send=self.request)

    def request(self, _s, _c, name, _idx):
        self.requests += 1
        n = name.decode()
        if n in self.values:
            self.queue.append(SimpleNamespace(param_id=name, param_value=self.values[n]))

    def recv_match(self, **_kw):
        return self.queue.pop(0) if self.queue else None


class AirframeBridgeTests(unittest.TestCase):
    def test_collect_params_returns_what_exists_and_stops_at_timeout(self):
        link = FakeParamLink({"FRAME_CLASS": 7.0, "SERVO7_FUNCTION": 39.0})
        clock = iter([i * 0.1 for i in range(1000)])
        got = af.collect_params(link, ["FRAME_CLASS", "SERVO7_FUNCTION", "SERVO20_FUNCTION"], timeout=3.0, clock=lambda: next(clock))
        self.assertEqual(got, {"FRAME_CLASS": 7.0, "SERVO7_FUNCTION": 39.0})
        self.assertGreater(link.requests, 3, "missing names are asked again")

    def test_detection_param_list_matches_the_server(self):
        src = (SCRIPTS.parent / "shared" / "airframe.ts").read_text()
        for name in ("FRAME_CLASS", "FRAME_TYPE", "MOT_PWM_MIN", "MOT_PWM_MAX", "SCR_ENABLE"):
            self.assertIn(f'"{name}"', src)
        self.assertEqual(af.DETECTION_PARAMS, ts.FRAME_PARAMS)
        self.assertIn("SERVO32_FUNCTION", af.DETECTION_PARAMS)

    def test_upload_arguments_are_validated(self):
        ok = b"MotorsMatrix:init(5)\n"
        af.validate_upload_args("mouse_motor_matrix.lua", None, ok)
        af.validate_upload_args("x.lua", "/APM/scripts", ok)
        for name, rdir, data in (("../x.lua", None, ok), ("x.txt", None, ok), ("x.lua", "/APM/../etc", ok),
                                 ("x.lua", "/a b", ok), ("x.lua", None, b""), ("x.lua", None, b"x" * (af.MAX_SCRIPT_BYTES + 1))):
            with self.assertRaises(ValueError, msg=(name, rdir, len(data))):
                af.validate_upload_args(name, rdir, data)


if __name__ == "__main__":
    unittest.main()
