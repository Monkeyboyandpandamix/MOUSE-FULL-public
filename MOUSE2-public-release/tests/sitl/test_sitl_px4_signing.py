"""MAVLink2 signing against PX4 v1.18 SITL (RI-S9b, PX4 part).

PX4 v1.18 follows the MAVLink signing spec (PX4-Autopilot#26894): SETUP_SIGNING
is accepted on any link while disarmed, the key is kept in
<storage>/mavlink/mavlink-signing-key.bin, every MAVLink instance enforces it
(there is no unenforced "USB" channel as on ArduPilot), HEARTBEAT and
RADIO_STATUS are always accepted unsigned, and signing is turned off only by
an all-zero key that is itself signed. MAV_SIGN_CFG no longer exists.

Opt-in, changes the SIMULATED vehicle's key: needs MOUSE_SITL_PX4_SIGNING=1,
MOUSE_SITL_PX4_LINK (e.g. udpin:0.0.0.0:16752) and MOUSE_SITL_PX4_LINK2 (a
second MAVLink instance of the same PX4, e.g. udpin:0.0.0.0:16754). Keys are
random per run and never printed. Signing is turned off at the end with the
key the test last confirmed; if that fails, delete the key file named in the
failure (MOUSE_SITL_PX4_KEY_FILE) and restart PX4.

    MOUSE_SITL_PX4_SIGNING=1 MOUSE_SITL_PX4_LINK=udpin:0.0.0.0:16752 \\
      MOUSE_SITL_PX4_LINK2=udpin:0.0.0.0:16754 python3 -m unittest tests.sitl.test_sitl_px4_signing -v
"""
import json
import os
import secrets
import subprocess
import sys
import time
import unittest

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
SCRIPTS = os.path.join(ROOT, "scripts")
ENABLED = os.environ.get("MOUSE_SITL_PX4_SIGNING", "").strip() == "1"
LINK = os.environ.get("MOUSE_SITL_PX4_LINK", "").strip()
LINK2 = os.environ.get("MOUSE_SITL_PX4_LINK2", "").strip()
WALL = float(os.environ.get("MOUSE_SITL_WALL_SCALE", "1"))  # stretch timeouts on a slow machine
KEY_FILE = os.environ.get("MOUSE_SITL_PX4_KEY_FILE", "<PX4 storage>/mavlink/mavlink-signing-key.bin")


def env_with(current=None, new=None):
    env = {k: v for k, v in os.environ.items()
           if k not in ("MOUSE_MAVLINK_SIGNING_KEY", "MOUSE_MAVLINK_SIGNING_NEW_KEY", "MAVLINK20")}
    if current is not None:
        env["MOUSE_MAVLINK_SIGNING_KEY"] = current
    if new is not None:
        env["MOUSE_MAVLINK_SIGNING_NEW_KEY"] = new
    return env


def run(script, args, connection, current=None, new=None, timeout=90):
    proc = subprocess.run(
        [sys.executable, os.path.join(SCRIPTS, script), *args, "--connection", connection],
        capture_output=True, text=True, timeout=timeout, env=env_with(current, new),
    )
    for k in (current, new):
        if k:
            assert k not in proc.stdout and k not in proc.stderr, "key material in bridge output"
    lines = [l for l in proc.stdout.strip().splitlines() if l.strip().startswith("{")]
    if not lines:
        return {"success": False, "error": f"no JSON output: {proc.stderr[-400:]}"}
    return json.loads(lines[-1])


def signing(action, connection, current=None, new=None, timeout_s=10):
    return run("mavlink_signing.py", ["--action", action, "--timeout", str(timeout_s * WALL)], connection, current, new,
               timeout=90 * WALL)


def param_read(key, connection):
    """A read-only request: answered only if PX4 accepted our signature (or signing is off)."""
    return run("mavlink_params.py", ["get", "--name", "NAV_ACC_RAD", "--timeout", str(6 * WALL)], connection, key)


def set_mode(mode, key, connection):
    return run("mavlink_vehicle_control.py", ["action", "--action", "set_mode", "--mode", mode, "--timeout", str(8 * WALL)], connection, key)


@unittest.skipUnless(ENABLED and LINK and LINK2, "set MOUSE_SITL_PX4_SIGNING=1, MOUSE_SITL_PX4_LINK and MOUSE_SITL_PX4_LINK2")
class Px4Signing(unittest.TestCase):
    holds = None  # the key PX4 is known to hold (None: signing off)
    results = {}

    @classmethod
    def setUpClass(cls):
        probe = signing("probe", LINK)
        if not probe.get("heard") or probe.get("signed"):
            raise AssertionError(f"start from a PX4 that does not sign (delete {KEY_FILE}): {probe}")
        cls.k1 = secrets.token_hex(32)
        cls.k2 = secrets.token_hex(32)

    @classmethod
    def tearDownClass(cls):
        print("\nPX4 signing results:", json.dumps(cls.results, indent=1))
        if cls.holds is not None:
            res = signing("disable", LINK, cls.holds)
            if not res.get("success"):
                raise AssertionError(f"signing may be left on: check with --action probe; else delete {KEY_FILE} "
                                     f"and restart PX4 ({res})")

    def test_1_flow(self):
        r = self.results
        # Unsigned before: everything is answered.
        self.assertTrue(param_read(None, LINK).get("success"))

        # Provision with an unsigned SETUP_SIGNING (PX4 accepts it on any link while it has no key).
        res = signing("setup", LINK, self.k1)
        r["setup"] = res
        self.assertTrue(res.get("success"), res)
        type(self).holds = self.k1

        # The key applies to every MAVLink instance (PX4 reloads it from the key file).
        r["status_link2_k1"] = signing("status", LINK2, self.k1).get("signedWithKey")
        r["status_link2_wrong"] = signing("status", LINK2, secrets.token_hex(32), timeout_s=5).get("signedWithKey")
        self.assertTrue(r["status_link2_k1"])
        self.assertFalse(r["status_link2_wrong"])

        # Signed requests are answered, unsigned and wrongly signed ones are not, on both links.
        for name, link in (("link1", LINK), ("link2", LINK2)):
            r[f"{name}_signed_read"] = param_read(self.k1, link).get("success")
            r[f"{name}_unsigned_read"] = param_read(None, link).get("success")
            r[f"{name}_wrong_key_read"] = param_read(secrets.token_hex(32), link).get("success")
            self.assertTrue(r[f"{name}_signed_read"], name)
            self.assertFalse(r[f"{name}_unsigned_read"], name)
            self.assertFalse(r[f"{name}_wrong_key_read"], name)
        # PX4 advances its signing timestamp only per packet sent or when it accepts a newer one: after
        # more than a minute without signed traffic its messages are older than pymavlink's 60 s replay
        # window. The bridges then send one signed TIMESYNC (mavlink_common.catch_up_px4_signing_clock).
        time.sleep(75)
        r["signed_read_after_75s_idle"] = param_read(self.k1, LINK2).get("success")
        self.assertTrue(r["signed_read_after_75s_idle"])
        # A mode change (disarmed): signed obeyed, unsigned ignored.
        r["signed_mode_posctl"] = set_mode("POSCTL", self.k1, LINK).get("success")
        r["unsigned_mode_loiter"] = set_mode("LOITER", None, LINK).get("success")
        r["signed_mode_loiter"] = set_mode("LOITER", self.k1, LINK).get("success")
        self.assertTrue(r["signed_mode_posctl"])
        self.assertFalse(r["unsigned_mode_loiter"])
        self.assertTrue(r["signed_mode_loiter"])

        # An unsigned SETUP_SIGNING cannot replace or remove the key.
        k_attacker = secrets.token_hex(32)
        r["unsigned_setup_attack"] = signing("setup", LINK2, k_attacker, timeout_s=5).get("success")
        r["unsigned_disable"] = signing("disable", LINK2, None, timeout_s=5).get("success")
        self.assertFalse(r["unsigned_setup_attack"])
        self.assertFalse(r["unsigned_disable"])
        self.assertTrue(signing("status", LINK, self.k1).get("signedWithKey"), "still on k1")

        # Rotate, signed with the current key, on the second link.
        res = signing("rotate", LINK2, self.k1, self.k2)
        r["rotate"] = {k: res.get(k) for k in ("success", "holds", "confirmed", "error")}
        self.assertTrue(res.get("success"), res)
        type(self).holds = self.k2
        r["old_key_read_after_rotate"] = param_read(self.k1, LINK).get("success")
        r["new_key_read_after_rotate"] = param_read(self.k2, LINK).get("success")
        self.assertFalse(r["old_key_read_after_rotate"])
        self.assertTrue(r["new_key_read_after_rotate"])

        # A rotation signed with the old key changes nothing.
        res = signing("rotate", LINK, self.k1, secrets.token_hex(32), timeout_s=5)
        r["stale_rotate"] = {k: res.get(k) for k in ("success", "holds", "changed")}
        self.assertFalse(res.get("success"))
        self.assertTrue(signing("status", LINK, self.k2).get("signedWithKey"), "still on k2")

        # Signed telemetry stream.
        proc = subprocess.Popen(
            [sys.executable, os.path.join(SCRIPTS, "mavlink_telemetry_stream.py"), "--connection", LINK],
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, env=env_with(self.k2),
        )
        rows = 0
        try:
            deadline = time.time() + 40 * WALL
            while time.time() < deadline and rows < 3:
                line = proc.stdout.readline()
                if not line:
                    break
                msg = json.loads(line)
                self.assertNotEqual(msg.get("type"), "error", msg)
                if "latitude" in msg:
                    rows += 1
        finally:
            proc.kill()
            proc.wait()
            proc.stdout.close()
        r["signed_stream_rows"] = rows
        self.assertGreaterEqual(rows, 3)

        # Remove: signed all-zero key; then unsigned works again.
        res = signing("disable", LINK2, self.k2)
        r["disable"] = {k: res.get(k) for k in ("success", "holds", "error")}
        self.assertTrue(res.get("success"), res)
        type(self).holds = None
        time.sleep(1)
        r["unsigned_read_after_disable"] = param_read(None, LINK).get("success")
        self.assertTrue(r["unsigned_read_after_disable"])


if __name__ == "__main__":
    unittest.main()
