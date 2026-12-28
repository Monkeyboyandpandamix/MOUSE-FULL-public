"""MAVLink2 signing against ArduPilot SITL (RI-S9b).

Opt-in: needs MOUSE_SITL_CONNECTION (the SITL's first port, which ArduPilot
treats like USB and which always accepts unsigned messages) and
MOUSE_SITL_SIGNING=1, because it stores a signing key on the SIMULATED
vehicle. The key is removed again at the end.

    MOUSE_SITL_SIGNING=1 MOUSE_SITL_CONNECTION=tcp:127.0.0.1:5760 \
        python3 -m unittest tests.sitl.test_sitl_signing -v

MOUSE_SITL_SIGNED_LINK (default tcp:127.0.0.1:5763) is a second SITL port,
where ArduPilot enforces signing.
"""
import json
import os
import subprocess
import sys
import time
import unittest

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
SCRIPTS = os.path.join(ROOT, "scripts")
CONN = os.environ.get("MOUSE_SITL_CONNECTION", "").strip()
SIGNING = os.environ.get("MOUSE_SITL_SIGNING", "").strip() == "1"
LINK = os.environ.get("MOUSE_SITL_SIGNED_LINK", "tcp:127.0.0.1:5763").strip()

KEY = "sitl-signing-test-passphrase"
WRONG_KEY = "a-different-passphrase-entirely"


def env_with(key):
    env = {k: v for k, v in os.environ.items() if k not in ("MOUSE_MAVLINK_SIGNING_KEY", "MAVLINK20")}
    if key is not None:
        env["MOUSE_MAVLINK_SIGNING_KEY"] = key
    return env


def run(script, args, connection, key, timeout=60):
    proc = subprocess.run(
        [sys.executable, os.path.join(SCRIPTS, script), *args, "--connection", connection],
        capture_output=True, text=True, timeout=timeout, env=env_with(key),
    )
    lines = [l for l in proc.stdout.strip().splitlines() if l.strip().startswith("{")]
    if not lines:
        return {"success": False, "error": f"no JSON output: {proc.stderr[-400:]}"}
    return json.loads(lines[-1])


def set_mode(mode, key, connection=LINK):
    return run("mavlink_vehicle_control.py", ["action", "--action", "set_mode", "--mode", mode, "--timeout", "6"], connection, key)


@unittest.skipUnless(CONN and SIGNING, "set MOUSE_SITL_CONNECTION and MOUSE_SITL_SIGNING=1")
class SitlSigningTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        res = run("mavlink_signing.py", ["--action", "setup"], CONN, KEY)
        if not res.get("success"):
            raise AssertionError(f"could not provision the signing key: {res}")

    @classmethod
    def tearDownClass(cls):
        run("mavlink_signing.py", ["--action", "disable"], CONN, None)
        time.sleep(1)
        res = set_mode("STABILIZE", None)
        if not res.get("success"):
            raise AssertionError(f"signing still enforced after disable: {res}")

    def test_a_status_with_the_right_key(self):
        self.assertTrue(run("mavlink_signing.py", ["--action", "status"], LINK, KEY).get("signedWithKey"))
        self.assertFalse(run("mavlink_signing.py", ["--action", "status", "--timeout", "4"], LINK, WRONG_KEY).get("signedWithKey"))

    def test_b_signed_bridge_is_obeyed(self):
        res = set_mode("GUIDED", KEY)
        self.assertTrue(res.get("success"), res)
        res = set_mode("STABILIZE", KEY)
        self.assertTrue(res.get("success"), res)

    def test_c_unsigned_bridge_is_ignored(self):
        res = set_mode("GUIDED", None)
        self.assertFalse(res.get("success"), res)

    def test_d_wrong_key_bridge_fails(self):
        res = set_mode("GUIDED", WRONG_KEY)
        self.assertFalse(res.get("success"), res)

    def test_e_signed_telemetry_stream_delivers_rows(self):
        proc = subprocess.Popen(
            [sys.executable, os.path.join(SCRIPTS, "mavlink_telemetry_stream.py"), "--connection", LINK],
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, env=env_with(KEY),
        )
        try:
            deadline = time.time() + 30
            rows = 0
            while time.time() < deadline and rows < 3:
                line = proc.stdout.readline()
                if not line:
                    break
                msg = json.loads(line)
                self.assertNotEqual(msg.get("type"), "error", msg)
                if "latitude" in msg:
                    rows += 1
            self.assertGreaterEqual(rows, 3)
        finally:
            proc.kill()
            proc.wait()


if __name__ == "__main__":
    unittest.main()
