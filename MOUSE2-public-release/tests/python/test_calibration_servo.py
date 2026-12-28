"""Calibration bridge (mavlink_calibration.py) and gripper servo script
(servo_control.py) against fakes. No pymavlink, GPIO, network or hardware.
Run: python3 -m unittest discover -s tests/python
"""
import importlib.util
import io
import json
import pathlib
import sys
import types
import unittest
from contextlib import ExitStack, redirect_stdout
from types import SimpleNamespace
from unittest import mock

SCRIPTS = pathlib.Path(__file__).resolve().parents[2] / "scripts"
sys.path.insert(0, str(SCRIPTS))


def load(name, alias):
    spec = importlib.util.spec_from_file_location(alias, SCRIPTS / f"{name}.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


cal = load("mavlink_calibration", "cal_mavlink_calibration")
ML = SimpleNamespace(MAV_CMD_PREFLIGHT_CALIBRATION=241, MAV_CMD_PREFLIGHT_REBOOT_SHUTDOWN=246, MAV_PARAM_TYPE_REAL32=9)
MAVUTIL = SimpleNamespace(mavlink=ML)


class TickClock:
    def __init__(self):
        self.now = 0.0

    def time(self):
        self.now += 0.05
        return self.now

    def sleep(self, dt):
        self.now += dt


class FC:
    target_system = 1
    target_component = 1

    def __init__(self, ack_result=0, ack=True):
        self.ack_result = ack_result
        self.ack = ack
        self.queue = []
        self.commands = []
        self.params = []
        self.mav = self

    def command_long_send(self, ts, tc, command, confirmation, *p):
        self.commands.append((command,) + tuple(p))
        if self.ack:
            self.queue.append(SimpleNamespace(kind="COMMAND_ACK", command=command, result=self.ack_result))

    def param_set_send(self, ts, tc, name, value, ptype):
        self.params.append((name.decode(), value))

    def recv_match(self, type=None, blocking=True, timeout=None):
        for i, m in enumerate(self.queue):
            if m.kind == type:
                return self.queue.pop(i)
        return None


def run(fn, fc, **kw):
    args = SimpleNamespace(connection="udpout:127.0.0.1:14550", timeout=1.0, **kw)
    out = io.StringIO()
    code = 0
    with ExitStack() as st:
        st.enter_context(mock.patch.object(cal, "time", TickClock()))
        st.enter_context(mock.patch.object(cal, "require_mavutil", lambda: MAVUTIL))
        st.enter_context(mock.patch.object(cal, "connect_mav", lambda m, c, t: fc))
        st.enter_context(redirect_stdout(out))
        try:
            fn(args)
        except SystemExit as e:
            code = e.code
    return code, json.loads(out.getvalue().strip().splitlines()[-1])


class CalibrationTests(unittest.TestCase):
    def test_each_mode_sets_its_preflight_calibration_param(self):
        expected = {  # index into (p1..p7) and value, per MAV_CMD_PREFLIGHT_CALIBRATION
            "gyro": (0, 1), "compass": (1, 1), "baro": (2, 1), "radio": (3, 1), "accel": (4, 1), "level": (4, 2),
        }
        for mode, (idx, val) in expected.items():
            fc = FC()
            code, out = run(cal.cmd_start, fc, mode=mode)
            self.assertEqual((code, out["success"], out["ack"]), (0, True, 0), mode)
            (cmd, *p), = fc.commands
            self.assertEqual(cmd, 241)
            want = [0] * 7
            want[idx] = val
            self.assertEqual(p, want, mode)

    def test_refused_calibration_is_not_reported_as_success(self):
        # MAV_RESULT 1 is TEMPORARILY_REJECTED (e.g. vehicle busy). It used to count as success.
        for result in (1, 2, 3, 4):
            code, out = run(cal.cmd_start, FC(ack_result=result), mode="accel")
            self.assertEqual(code, 1, result)
            self.assertFalse(out["success"], result)
        code, out = run(cal.cmd_start, FC(ack_result=5), mode="accel")  # IN_PROGRESS
        self.assertTrue(out["success"])

    def test_no_ack_is_reported_with_a_null_ack(self):
        code, out = run(cal.cmd_start, FC(ack=False), mode="gyro")
        self.assertEqual(code, 0)
        self.assertIsNone(out["ack"], "the server can tell 'sent, unconfirmed' from 'accepted'")

    def test_esc_sets_the_parameter_then_reboots(self):
        fc = FC()
        code, out = run(cal.cmd_start, fc, mode="esc")
        self.assertEqual(code, 0)
        self.assertEqual(fc.params, [("ESC_CALIBRATION", 3.0)])
        self.assertEqual(fc.commands[0][:2], (246, 1))

    def test_unsupported_mode_sends_nothing(self):
        fc = FC()
        code, out = run(cal.cmd_start, fc, mode="magic")
        self.assertEqual(code, 1)
        self.assertIn("Unsupported", out["error"])
        self.assertEqual(fc.commands, [])

    def test_cancel(self):
        fc = FC()
        code, out = run(cal.cmd_cancel, fc)
        self.assertEqual((code, out["ack"]), (0, 0))
        self.assertEqual(fc.commands[0], (246, 0, 0, 0, 0, 0, 0, 0))

    def test_connection_helpers(self):
        self.assertEqual(cal.parse_connection("serial:/dev/ttyAMA0:921600"), "/dev/ttyAMA0,921600")
        self.assertEqual(cal.parse_connection(""), "")
        with self.assertRaisesRegex(RuntimeError, "required"):
            cal.connect_mav(MAVUTIL, " ", 1.0)
        import mavlink_common
        with mock.patch.object(mavlink_common, "open_mavlink", return_value=SimpleNamespace(wait_heartbeat=lambda timeout: None)):
            with self.assertRaisesRegex(RuntimeError, "No heartbeat"):
                cal.connect_mav(MAVUTIL, "udpout:127.0.0.1:14550", 1.0)
        fc = FC()
        fc.queue.append(SimpleNamespace(kind="PARAM_VALUE", param_id=b"ESC_CALIBRATION\x00", param_value=3.0))
        fc.param_request_read_send = lambda *a: None
        with mock.patch.object(cal, "time", TickClock()):
            self.assertEqual(cal.wait_param(fc, "esc_calibration", 1.0), 3.0)
            self.assertIsNone(cal.wait_param(fc, "ESC_CALIBRATION", 0.5))
            self.assertIsNone(cal.command_ack(fc, 241, 0.5))


class FakePi:
    def __init__(self, connected=True):
        self.connected = connected
        self.pulses = []
        self.stopped = False

    def set_mode(self, pin, mode):
        self.mode = (pin, mode)

    def set_servo_pulsewidth(self, pin, width):
        self.pulses.append((pin, width))

    def stop(self):
        self.stopped = True


def load_servo(pi):
    fake_pigpio = types.ModuleType("pigpio")
    fake_pigpio.OUTPUT = 1
    fake_pigpio.pi = lambda: pi
    with mock.patch.dict(sys.modules, {"pigpio": fake_pigpio}):
        mod = load("servo_control", "servo_control_under_test")
    mod.time = SimpleNamespace(sleep=lambda s: None)
    return mod


def run_servo(mod, argv):
    out = io.StringIO()
    code = 0
    with mock.patch.object(sys, "argv", ["servo_control.py"] + argv), redirect_stdout(out):
        try:
            mod.main()
        except SystemExit as e:
            code = e.code
    return code, out.getvalue().strip()


class ServoTests(unittest.TestCase):
    def test_angle_is_clamped_and_pwm_stopped_after_hold(self):
        pi = FakePi()
        servo = load_servo(pi)
        code, out = run_servo(servo, ["angle", "--value", "250", "--json"])
        self.assertEqual(code, 0)
        self.assertTrue(json.loads(out)["success"])
        widths = [w for _, w in pi.pulses]
        # 2 pulses clamped to 180 degrees (max pulse), PWM stopped after the hold, stopped again on cleanup.
        self.assertEqual(widths, [2500, 2500, 0, 0])
        self.assertTrue(pi.stopped, "GPIO released on exit")
        pi2 = FakePi()
        servo = load_servo(pi2)
        run_servo(servo, ["angle", "--value", "-40", "--json"])
        self.assertEqual(pi2.pulses[0][1], 500)

    def test_open_close_and_status(self):
        pi = FakePi()
        servo = load_servo(pi)
        code, out = run_servo(servo, ["close", "--json"])
        self.assertEqual((code, json.loads(out)["angle"]), (0, 0))
        self.assertEqual([w for _, w in pi.pulses], [500, 500, 500, 0, 0])  # 3 pulses, stop, cleanup stop
        pi.pulses.clear()
        code, out = run_servo(servo, ["open", "--json"])
        self.assertEqual(json.loads(out)["angle"], 180)
        self.assertEqual([w for _, w in pi.pulses], [2500, 2500, 0, 0])
        code, out = run_servo(servo, ["status", "--json"])
        self.assertEqual(json.loads(out)["gpio_library"], "pigpio")
        code, out = run_servo(servo, ["status"])
        self.assertEqual(out, "Servo controller ready")

    def test_angle_without_value_moves_nothing(self):
        pi = FakePi()
        servo = load_servo(pi)
        code, out = run_servo(servo, ["angle", "--json"])
        self.assertFalse(json.loads(out)["success"])
        self.assertEqual([w for _, w in pi.pulses if w], [])

    def test_daemon_unavailable_is_an_error(self):
        pi = FakePi(connected=False)
        servo = load_servo(pi)
        code, out = run_servo(servo, ["open", "--json"])
        self.assertEqual(code, 1)
        self.assertIn("pigpio daemon", json.loads(out)["error"])
        self.assertEqual(pi.pulses[-1:], [(4, 0)])  # cleanup still stops the PWM
        code, out = run_servo(servo, ["open"])
        self.assertTrue(out.startswith("Error:"))

    def test_rpi_gpio_fallback(self):
        calls = []

        class PWM:
            def __init__(self, pin, freq):
                calls.append(("pwm", pin, freq))

            def start(self, d):
                calls.append(("start", d))

            def ChangeDutyCycle(self, d):
                calls.append(("duty", d))

            def stop(self):
                calls.append(("stop",))

        gpio = types.ModuleType("RPi.GPIO")
        gpio.BCM, gpio.OUT = 11, 0
        gpio.setwarnings = lambda f: None
        gpio.setmode = lambda m: None
        gpio.setup = lambda pin, mode: None
        gpio.PWM = PWM
        gpio.cleanup = lambda: calls.append(("cleanup",))
        rpi = types.ModuleType("RPi")
        rpi.GPIO = gpio
        with mock.patch.dict(sys.modules, {"pigpio": None, "RPi": rpi, "RPi.GPIO": gpio}):
            servo = load("servo_control", "servo_control_rpi")
        servo.time = SimpleNamespace(sleep=lambda s: None)
        code, out = run_servo(servo, ["angle", "--value", "90", "--json"])
        self.assertEqual(code, 0)
        self.assertIn(("duty", 7.5), calls)
        self.assertEqual(calls[-3:], [("duty", 0), ("stop",), ("cleanup",)])

    def test_no_gpio_library_exits(self):
        out = io.StringIO()
        with mock.patch.dict(sys.modules, {"pigpio": None, "RPi": None, "RPi.GPIO": None}), redirect_stdout(out):
            with self.assertRaises(SystemExit):
                load("servo_control", "servo_control_none")
        self.assertIn("No GPIO library", out.getvalue())


if __name__ == "__main__":
    unittest.main()
