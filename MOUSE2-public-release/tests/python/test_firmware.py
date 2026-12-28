"""Tests for scripts/mavlink_firmware.py safety checks (FW-ARMED).

Fake MAVLink connection and uploader; no pymavlink or hardware required.
"""
import importlib.util
import io
import json
import pathlib
import sys
import types
import unittest
from contextlib import redirect_stdout
from unittest import mock

SCRIPT = pathlib.Path(__file__).resolve().parents[2] / "scripts" / "mavlink_firmware.py"
spec = importlib.util.spec_from_file_location("mavlink_firmware", SCRIPT)
fw = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fw)


class Hb:
    def __init__(self, autopilot=3, base_mode=0):
        self.autopilot = autopilot
        self.base_mode = base_mode


class FakeMav:
    def __init__(self, beats):
        self.beats = list(beats)
        self.closed = False

    def recv_match(self, type=None, blocking=True, timeout=None):
        return self.beats.pop(0) if self.beats else None

    def close(self):
        self.closed = True


class FakeMavutil:
    def __init__(self, beats):
        self.mav = FakeMav(beats)
        self.opened = None

    def mavlink_connection(self, port, baud=None, autoreconnect=False):
        self.opened = (port, baud)
        return self.mav


class Clock:
    """Each read advances 0.5 s, so a 3 s wait gives up after a few polls."""
    def __init__(self):
        self.t = 0.0

    def __call__(self):
        self.t += 0.5
        return self.t


class ArmedState(unittest.TestCase):
    def state(self, beats):
        mu = FakeMavutil(beats)
        result = fw.armed_state("/dev/ttyACM0", "115200", mavutil=mu, clock=Clock())
        self.assertTrue(mu.mav.closed, "the port must be released before the uploader opens it")
        return result

    def test_armed_autopilot(self):
        self.assertIs(self.state([Hb(base_mode=128 | 81)]), True)

    def test_disarmed_autopilot(self):
        self.assertIs(self.state([Hb(base_mode=81)]), False)

    def test_other_components_are_ignored(self):
        # A GCS heartbeat (autopilot INVALID) that claims "armed" says nothing about the vehicle.
        self.assertIs(self.state([Hb(autopilot=8, base_mode=128), Hb(base_mode=81)]), False)

    def test_silence_means_unknown(self):
        # A board in its bootloader sends nothing: recovery must still be possible.
        self.assertIsNone(self.state([]))

    def test_open_failure_means_unknown(self):
        class Broken:
            def mavlink_connection(self, *a, **k):
                raise OSError("port busy")
        self.assertIsNone(fw.armed_state("/dev/x", "115200", mavutil=Broken(), clock=Clock()))


class FlashRefusal(unittest.TestCase):
    def run_cmd(self, fn, args, armed):
        out = io.StringIO()
        with mock.patch.object(fw, "armed_state", return_value=armed), \
             mock.patch.object(fw, "run_with_template", return_value=(0, "ok", "")) as upl, \
             mock.patch.dict("os.environ", {"MOUSE_FIRMWARE_UPLOADER": "true {file}", "MOUSE_BOOTLOADER_RECOVERY_CMD": "true"}), \
             redirect_stdout(out):
            try:
                fn(args)
                code = 0
            except SystemExit as e:
                code = e.code
        return code, json.loads(out.getvalue().strip().splitlines()[-1]), upl

    def test_flash_refused_while_armed(self):
        args = types.SimpleNamespace(file=__file__, connection="serial:/dev/ttyACM0:115200")
        code, msg, upl = self.run_cmd(fw.cmd_flash, args, armed=True)
        self.assertEqual(code, 1)
        self.assertIn("armed", msg["error"])
        upl.assert_not_called()

    def test_recover_refused_while_armed(self):
        args = types.SimpleNamespace(connection="serial:/dev/ttyACM0:115200")
        code, msg, upl = self.run_cmd(fw.cmd_recover, args, armed=True)
        self.assertEqual(code, 1)
        upl.assert_not_called()

    def test_flash_runs_when_disarmed_or_silent(self):
        args = types.SimpleNamespace(file=__file__, connection="serial:/dev/ttyACM0:115200")
        for armed in (False, None):
            code, msg, upl = self.run_cmd(fw.cmd_flash, args, armed=armed)
            self.assertEqual(code, 0, msg)
            upl.assert_called_once()


class UploaderTimeout(unittest.TestCase):
    def test_hung_uploader_is_reported_not_waited_for(self):
        rc, _out, err = fw.run_with_template(f"{sys.executable} -c 'import time; time.sleep(5)'", "", "", "", timeout=0.3)
        self.assertEqual(rc, 124)
        self.assertIn("did not finish", err)


if __name__ == "__main__":
    unittest.main()
