"""Per-vehicle signing keys and rotation against ArduPilot SITL (RI-S9b).

Opt-in, like test_sitl_signing.py: needs MOUSE_SITL_CONNECTION (the SITL's
first port, which ArduPilot treats like USB: always accepts unsigned) and
MOUSE_SITL_SIGNING=1, because it stores signing keys on the SIMULATED vehicle.
Everything happens on MOUSE_SITL_SIGNED_LINK (default tcp:127.0.0.1:5763), a
port where ArduPilot enforces signing, so a rotation there must itself be
signed with the old key. Keys are random per run and never printed. Signing is
turned off over the first port at the end whatever happens.

    MOUSE_SITL_SIGNING=1 MOUSE_SITL_CONNECTION=tcp:127.0.0.1:5760 \\
        python3 -m unittest tests.sitl.test_sitl_signing_rotation -v

ScriptRotation drives scripts/mavlink_signing.py exactly as the server does
(keys in the environment). ServerRotation, which also needs
MOUSE_SITL_SERVER_URL and MOUSE_SITL_SERVER_CREDS (a scratch server, see
test_sitl_server.py), drives the HTTP routes: the server makes and keeps the
keys, so that test can only check behaviour (its bridges are obeyed, unsigned
ones are not), never a key.
"""
import json
import os
import secrets
import subprocess
import sys
import time
import unittest
import urllib.error
import urllib.request

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
SCRIPTS = os.path.join(ROOT, "scripts")
CONN = os.environ.get("MOUSE_SITL_CONNECTION", "").strip()
SIGNING = os.environ.get("MOUSE_SITL_SIGNING", "").strip() == "1"
LINK = os.environ.get("MOUSE_SITL_SIGNED_LINK", "tcp:127.0.0.1:5763").strip()
URL = os.environ.get("MOUSE_SITL_SERVER_URL", "").rstrip("/")
CREDS = os.environ.get("MOUSE_SITL_SERVER_CREDS", "")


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


def set_mode(mode, key, connection=LINK):
    return run("mavlink_vehicle_control.py", ["action", "--action", "set_mode", "--mode", mode, "--timeout", "6"], connection, key)


def turn_signing_off():
    run("mavlink_signing.py", ["--action", "disable"], CONN)
    time.sleep(1)


@unittest.skipUnless(CONN and SIGNING, "set MOUSE_SITL_CONNECTION and MOUSE_SITL_SIGNING=1")
class ScriptRotation(unittest.TestCase):
    """provision → signed works → unsigned refused → rotate → old refused, new works → remove."""

    @classmethod
    def setUpClass(cls):
        turn_signing_off()  # start from an unsigned vehicle
        cls.k1 = secrets.token_hex(32)
        cls.k2 = secrets.token_hex(32)

    @classmethod
    def tearDownClass(cls):
        turn_signing_off()
        res = set_mode("STABILIZE", None)
        if not res.get("success"):
            raise AssertionError(f"signing still enforced after cleanup: {res}")

    def test_flow(self):
        # 1. Provision over the enforcing link (vehicle unsigned so far).
        r = run("mavlink_signing.py", ["--action", "rotate"], LINK, current=None, new=self.k1)
        self.assertTrue(r.get("success"), r)
        self.assertEqual(r.get("holds"), "new")

        # 2. A bridge signing with the key is obeyed; 3. unsigned is ignored.
        self.assertTrue(set_mode("GUIDED", self.k1).get("success"))
        self.assertTrue(set_mode("STABILIZE", self.k1).get("success"))
        self.assertFalse(set_mode("GUIDED", None).get("success"))

        # 4. Rotate over the same enforcing link: SETUP_SIGNING signed with k1.
        r = run("mavlink_signing.py", ["--action", "rotate"], LINK, current=self.k1, new=self.k2)
        self.assertTrue(r.get("success"), r)
        self.assertEqual(r.get("holds"), "new")

        # 5. The old key is refused, the new one works, unsigned still refused.
        self.assertFalse(set_mode("GUIDED", self.k1).get("success"))
        self.assertTrue(set_mode("GUIDED", self.k2).get("success"))
        self.assertTrue(set_mode("STABILIZE", self.k2).get("success"))
        self.assertFalse(set_mode("GUIDED", None).get("success"))
        status = run("mavlink_signing.py", ["--action", "status", "--timeout", "4"], LINK, current=self.k1)
        self.assertFalse(status.get("signedWithKey"))

        # 6. A rotation signed with the wrong (old) key changes nothing.
        k3 = secrets.token_hex(32)
        r = run("mavlink_signing.py", ["--action", "rotate", "--timeout", "4"], LINK, current=self.k1, new=k3)
        self.assertFalse(r.get("success"), r)
        self.assertEqual(r.get("holds"), "old")
        self.assertTrue(set_mode("GUIDED", self.k2).get("success"))
        self.assertTrue(set_mode("STABILIZE", self.k2).get("success"))

        # 7. Remove over the enforcing link (signed with k2): unsigned works again.
        r = run("mavlink_signing.py", ["--action", "disable"], LINK, current=self.k2)
        self.assertTrue(r.get("success"), r)
        self.assertEqual(r.get("holds"), "none")
        time.sleep(1)
        self.assertTrue(set_mode("GUIDED", None).get("success"))
        self.assertTrue(set_mode("STABILIZE", None).get("success"))


def api(method, path, token=None, body=None, timeout=120):
    req = urllib.request.Request(URL + path, method=method,
                                 data=None if body is None else json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json", **({"x-session-token": token} if token else {})})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")


@unittest.skipUnless(CONN and SIGNING and URL and CREDS, "set MOUSE_SITL_SERVER_URL and MOUSE_SITL_SERVER_CREDS too")
class ServerRotation(unittest.TestCase):
    """The same flow through the server's routes and its own bridges."""

    @classmethod
    def setUpClass(cls):
        turn_signing_off()
        user, password = next(l.strip().split(":", 1) for l in open(CREDS) if l.startswith("admin:"))
        status, body = api("POST", "/api/auth/login", body={"username": user, "password": password})
        assert status == 200 and body.get("sessionToken"), status
        cls.token = body["sessionToken"]

    @classmethod
    def tearDownClass(cls):
        # Drop the server's key without touching the vehicle, then reset the vehicle over USB.
        api("POST", "/api/mavlink/signing/remove", cls.token, {"connectionString": LINK, "forget": True})
        turn_signing_off()

    def server_mode(self, mode):
        return api("POST", "/api/mavlink/vehicle/action", self.token, {"connectionString": LINK, "action": "set_mode", "mode": mode})

    def test_flow(self):
        status, p = api("POST", "/api/mavlink/signing/provision", self.token, {"connectionString": LINK, "droneId": "sitl"})
        self.assertEqual(status, 200, p)
        fp1 = p["entry"]["fingerprint"]
        self.assertRegex(fp1, r"^[0-9a-f]{16}$")
        self.assertNotIn("key", {k for k in p["entry"] if k not in ("hasKey",)})

        # The server's own bridges sign with the stored key and are obeyed...
        s, r = self.server_mode("GUIDED")
        self.assertEqual(s, 200, r)
        s, r = self.server_mode("STABILIZE")
        self.assertEqual(s, 200, r)
        # ...an unsigned bridge is not.
        self.assertFalse(set_mode("GUIDED", None).get("success"))

        status, rot = api("POST", "/api/mavlink/signing/rotate", self.token, {"connectionString": LINK})
        self.assertEqual(status, 200, rot)
        self.assertNotEqual(rot["entry"]["fingerprint"], fp1)
        s, r = self.server_mode("GUIDED")
        self.assertEqual(s, 200, r)
        s, r = self.server_mode("STABILIZE")
        self.assertEqual(s, 200, r)
        self.assertFalse(set_mode("GUIDED", None).get("success"))

        status, ver = api("POST", "/api/mavlink/signing/verify", self.token, {"connectionString": LINK})
        self.assertEqual(status, 200, ver)
        self.assertTrue(ver["signsWithStoredKey"])

        status, rm = api("POST", "/api/mavlink/signing/remove", self.token, {"connectionString": LINK})
        self.assertEqual(status, 200, rm)
        time.sleep(1)
        self.assertTrue(set_mode("GUIDED", None).get("success"))
        self.assertTrue(set_mode("STABILIZE", None).get("success"))

        status, audit = api("GET", "/api/mavlink/signing/audit", self.token)
        self.assertEqual(status, 200)
        events = [e["event"] for e in audit["entries"][:4]]
        self.assertEqual(events, ["remove", "verify", "rotate", "provision"])


if __name__ == "__main__":
    unittest.main()
