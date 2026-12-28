"""Remote link end to end (REMOTE-LINK-1): ArduCopter SITL <-> companion relay
(outbound WebSocket) <-> M.O.U.S.E. server <-> the server's existing bridges.

Opt-in. Needs:
  MOUSE_SITL_CONNECTION     SITL's first port, used by this test as an observer
                            and (with MOUSE_SITL_FLY=1) to fly; sysid 250, never
                            sends HEARTBEAT, so the vehicle does not count it as a GCS
  MOUSE_SITL_RELAY_FC       the SITL port the companion relays (default tcp:127.0.0.1:5762)
  MOUSE_SITL_SERVER_URL     a scratch server (PYTHON_PATH with pymavlink)
  MOUSE_SITL_SERVER_CREDS   its data/bootstrap_credentials.txt (admin line used)
Optional:
  MOUSE_SITL_REMOTE_SERVER  URL the companion dials (default: the server URL), e.g.
                            https://127.0.0.1:5128 for the server's TLS listener
  MOUSE_SITL_REMOTE_PIN     SHA-256 pin of that listener's certificate
  MOUSE_SITL_FLY=1          also fly, cut the relay and check the GCS failsafe

Prints measured numbers (latencies, failsafe reaction).
"""
import json
import os
import pathlib
import signal
import statistics
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.error
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parents[2]
CONN = os.environ.get("MOUSE_SITL_CONNECTION")
FLY = os.environ.get("MOUSE_SITL_FLY") == "1"
URL = os.environ.get("MOUSE_SITL_SERVER_URL", "").rstrip("/")
CREDS = os.environ.get("MOUSE_SITL_SERVER_CREDS", "")
FC = os.environ.get("MOUSE_SITL_RELAY_FC", "tcp:127.0.0.1:5762")
REMOTE = os.environ.get("MOUSE_SITL_REMOTE_SERVER", URL).rstrip("/")
PIN = os.environ.get("MOUSE_SITL_REMOTE_PIN", "")
COMPANION = ROOT / "scripts" / "companion" / "remote_link.py"
COPTER_GUIDED, COPTER_LOITER, COPTER_RTL, COPTER_LAND, COPTER_SMART_RTL = 4, 5, 6, 9, 21
GCS_TIMEOUT_S = 5


def api(method, path, token=None, body=None, timeout=60):
    req = urllib.request.Request(URL + path, method=method,
                                 data=None if body is None else json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json", **({"x-session-token": token} if token else {})})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")


@unittest.skipUnless(CONN and URL and CREDS, "set MOUSE_SITL_CONNECTION, MOUSE_SITL_SERVER_URL and MOUSE_SITL_SERVER_CREDS")
class RemoteLinkEndToEnd(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from pymavlink import mavutil
        cls.mavutil = mavutil
        with open(CREDS) as f:
            user, password = next(l.strip().split(":", 1) for l in f if l.startswith("admin:"))
        status, body = api("POST", "/api/auth/login", body={"username": user, "password": password})
        assert status == 200 and body.get("sessionToken"), status
        cls.token = body["sessionToken"]
        # Remote-link policy (REMOTE-LINK-POLICY): SITL has no per-drone signing key here, so
        # this run turns "require signing" off (restored after) and checks the GCS-failsafe
        # protection against the simulated vehicle; the signing tests cover signing.
        _, pol = api("GET", "/api/remote-link/policy", cls.token)
        cls.saved_policy = {k: pol["policy"][k] for k in ("requireSigning", "requireGcsFailsafe", "shortCodes")}
        status, body = api("PUT", "/api/remote-link/policy", cls.token, {"requireSigning": False, "requireGcsFailsafe": True})
        assert status == 200, body
        status, drone = api("POST", "/api/drones", cls.token, {"name": "Remote SITL", "callsign": "RL-SITL-%d" % int(time.time()),
                                                               "connectionString": "tcp:127.0.0.1:9"})
        assert status == 200, drone
        cls.drone_id = str(drone["id"])
        status, enr = api("POST", "/api/remote-link/enrollments", cls.token, {"droneId": cls.drone_id, "ttlMinutes": 5})
        assert status == 200, enr
        cls.tmp = tempfile.mkdtemp()
        cls.cred_file = os.path.join(cls.tmp, "remote-link.json")
        cmd = [sys.executable, str(COMPANION), "enroll", "--server", REMOTE, "--credential-file", cls.cred_file, "--code-stdin", "--device-name", "sitl-companion"]
        if PIN:
            cmd += ["--pin-sha256", PIN]
        t0 = time.time()
        p = subprocess.run(cmd, input=enr["secretCode"] + "\n", capture_output=True, text=True, timeout=60)
        assert p.returncode == 0, p.stderr[-500:]
        cls.enroll_s = time.time() - t0
        assert enr["secretCode"].replace("-", "") not in p.stderr + p.stdout
        cls.relay = None
        cls.start_relay()
        cls.mon = mavutil.mavlink_connection(CONN, source_system=250, autoreconnect=False)
        assert cls.mon.wait_heartbeat(timeout=30) is not None
        cls.mon.mav.request_data_stream_send(cls.mon.target_system, cls.mon.target_component, mavutil.mavlink.MAV_DATA_STREAM_ALL, 4, 1)

    @classmethod
    def start_relay(cls):
        cls.relay_log = open(os.path.join(cls.tmp, "relay.log"), "a")
        cls.relay = subprocess.Popen([sys.executable, str(COMPANION), "run", "--credential-file", cls.cred_file, "--fc", FC],
                                     stdout=cls.relay_log, stderr=subprocess.STDOUT)
        cls.relay_started = time.time()

    @classmethod
    def tearDownClass(cls):
        api("DELETE", "/api/telemetry/streams/%s" % cls.drone_id, cls.token)
        api("PUT", "/api/remote-link/policy", cls.token, cls.saved_policy)
        if cls.relay and cls.relay.poll() is None:
            cls.relay.send_signal(signal.SIGTERM)
            try:
                cls.relay.wait(10)
            except subprocess.TimeoutExpired:
                cls.relay.kill()
        cls.relay_log.close()
        try:
            cls.mon.close()
        except Exception:
            pass

    # -- helpers ---------------------------------------------------------------------
    def device(self):
        status, body = api("GET", "/api/remote-link/devices", self.token)
        self.assertEqual(status, 200)
        return next(d for d in body["devices"] if d["droneId"] == self.drone_id and not d["revokedAt"])

    def wait(self, cond, seconds, what):
        deadline = time.time() + seconds
        while time.time() < deadline:
            v = cond()
            if v:
                return v
            time.sleep(0.1)
        self.fail("timed out waiting for " + what)

    def mode(self, timeout=3):
        hb = self.mon.recv_match(type="HEARTBEAT", blocking=True, timeout=timeout)
        while hb is not None and (hb.get_srcSystem() != self.mon.target_system or hb.autopilot == 8):
            hb = self.mon.recv_match(type="HEARTBEAT", blocking=True, timeout=timeout)
        return None if hb is None else (hb.custom_mode, bool(hb.base_mode & 128))

    def drain(self):
        while self.mon.recv_match(blocking=False) is not None:
            pass

    # -- tests -------------------------------------------------------------------------
    def test_1_linked_and_drone_points_at_relay(self):
        d = self.wait(lambda: (lambda x: x if x["link"] and x["link"]["connected"] and x["link"]["vehicleSysId"] else None)(self.device()),
                      60, "the relay to connect and carry a vehicle heartbeat")
        status, drone = api("GET", "/api/drones/%s" % self.drone_id, self.token)
        self.assertEqual(drone["connectionString"], "tcp:127.0.0.1:%d" % d["localPort"])
        print("\n  enrolled in %.2f s; relay connected and first vehicle heartbeat on the server %.2f s after start (remote %s)" %
              (self.enroll_s, time.time() - self.relay_started, d["link"]["remoteAddress"]))

    def test_1b_gcs_failsafe_policy(self):
        """FS_GCS_ENABLE 0 on the vehicle: the drone is restricted (arm refused by the server,
        RTL allowed); back on: allowed. The parameter is written through the relay by the
        Parameters route, which the policy lets through."""
        d = self.device()
        conn = d["connectionString"]
        policy = lambda: self.device()["policy"]["gcsFailsafe"]
        status, orig = api("GET", "/api/mavlink/params/FS_GCS_ENABLE?connectionString=%s" % conn, self.token)
        self.assertEqual(status, 200, orig)
        original = orig["value"]
        try:
            t0 = time.time()
            status, body = api("PATCH", "/api/mavlink/params/FS_GCS_ENABLE", self.token, {"connectionString": conn, "value": 0})
            self.assertEqual(status, 200, body)
            st = self.wait(lambda: (lambda p: p if p["state"] == "blocked" else None)(policy()), 30, "blocked after FS_GCS_ENABLE=0")
            print("\n  FS_GCS_ENABLE=0 written through the relay: blocked %.2f s after the write (%s, autopilot %s)" %
                  (time.time() - t0, st["param"], st["autopilot"]))
            status, body = api("POST", "/api/mavlink/vehicle/action", self.token, {"connectionString": conn, "action": "arm"})
            self.assertNotEqual(status, 200, body)
            self.assertIn("restricted by the remote-link policy", body.get("error", ""))
            self.drain()
            self.assertFalse((self.mode() or (0, False))[1], "the vehicle was not armed")
            status, body = api("POST", "/api/mavlink/vehicle/action", self.token, {"connectionString": conn, "action": "set_mode", "mode": "RTL"})
            print("  restricted: arm refused by the server (%s); set_mode RTL allowed through: HTTP %d %s" %
                  (self.device()["policy"]["reasons"][0][:60], status, "ok" if body.get("success") else body.get("error", "")[:80]))
            self.assertNotIn("restricted by the remote-link policy", body.get("error", ""))
            t0 = time.time()
            status, body = api("PATCH", "/api/mavlink/params/FS_GCS_ENABLE", self.token, {"connectionString": conn, "value": 1})
            self.assertEqual(status, 200, body)
            st = self.wait(lambda: (lambda p: p if p["state"] == "ok" else None)(policy()), 30, "ok after FS_GCS_ENABLE=1")
            print("  FS_GCS_ENABLE=1: allowed %.2f s after the write (%s)" % (time.time() - t0, st["reason"]))
            self.assertFalse(self.device()["policy"]["restricted"])
        finally:
            # Left on (SITL's default is 0): the later tests fly commands through the relay,
            # which the policy allows only with the GCS failsafe on.
            api("PATCH", "/api/mavlink/params/FS_GCS_ENABLE", self.token, {"connectionString": conn, "value": original or 1})
            self.wait(lambda: policy()["state"] in ("ok", "blocked"), 30, "re-check after restore")
        print("  FS_GCS_ENABLE was %s before this test" % original)

    def test_2_round_trip_latency_through_relay(self):
        d = self.device()
        relay = self.mavutil.mavlink_connection(d["connectionString"], source_system=251, autoreconnect=False)
        try:
            self.assertIsNotNone(relay.wait_heartbeat(timeout=20))
            rtts = []
            for i in range(20):
                t0 = time.time()
                # By index: parameter names differ between ArduPilot versions.
                relay.mav.param_request_read_send(relay.target_system, 1, b"", i)
                m = relay.recv_match(type="PARAM_VALUE", blocking=True, timeout=5)
                while m is not None and m.param_index != i:
                    m = relay.recv_match(type="PARAM_VALUE", blocking=True, timeout=5)
                self.assertIsNotNone(m, "PARAM_VALUE through the relay")
                rtts.append((time.time() - t0) * 1000)
        finally:
            relay.close()
        print("\n  PARAM_REQUEST_READ round trip through the relay: median %.1f ms, max %.1f ms (n=20)" % (statistics.median(rtts), max(rtts)))

    def test_3_telemetry_stream_rows_arrive(self):
        d = self.device()
        t0 = time.time()
        status, body = api("POST", "/api/telemetry/streams", self.token, {"droneId": self.drone_id, "connectionString": d["connectionString"]})
        self.assertEqual(status, 200, body)

        def rows():
            _, b = api("GET", "/api/telemetry/streams", self.token)
            s = next((x for x in b["streams"] if x["droneId"] == self.drone_id), None)
            return s if s and s["rows"] >= 5 else None
        s = self.wait(rows, 60, "telemetry rows from the stream over the relay")
        print("\n  telemetry stream over the relay: %d rows %.1f s after start" % (s["rows"], time.time() - t0))

    def test_4_mode_change_command(self):
        d = self.device()
        for target, number in (("LOITER", COPTER_LOITER), ("STABILIZE", 0)):
            self.drain()
            t0 = time.time()
            status, body = api("POST", "/api/mavlink/vehicle/action", self.token,
                               {"connectionString": d["connectionString"], "action": "set_mode", "mode": target})
            self.assertEqual(status, 200, body)
            self.assertTrue(body.get("success"), body)
            self.wait(lambda: (self.mode() or (None,))[0] == number, 15, "mode %s on the observer link" % target)
            print("\n  set_mode %s through the server and relay: confirmed on the vehicle in %.2f s (API call included)" % (target, time.time() - t0))

    @unittest.skipUnless(FLY, "MOUSE_SITL_FLY=1 flies the simulated vehicle")
    def test_5_relay_loss_triggers_gcs_failsafe(self):
        d = self.device()
        # Lost-link return set through the server and the relay (POST /api/mavlink/failsafe/lost-link).
        status, body = api("POST", "/api/mavlink/failsafe/lost-link", self.token,
                           {"connectionString": d["connectionString"], "action": "retrace_then_rtl", "gcsTimeoutS": GCS_TIMEOUT_S,
                            "rcLoss": False, "pilotHasRc": False}, timeout=120)
        self.assertEqual(status, 200, body)
        # The telemetry stream (test_3) is the only ground station sending heartbeats, and only over the relay.
        _, b = api("GET", "/api/telemetry/streams", self.token)
        self.assertTrue(any(x["droneId"] == self.drone_id and x["running"] for x in b["streams"]))

        m, mav = self.mon, self.mavutil.mavlink
        m.mav.command_long_send(m.target_system, m.target_component, mav.MAV_CMD_DO_SET_MODE, 0, 1, COPTER_GUIDED, 0, 0, 0, 0, 0)
        self.wait(lambda: (self.mode() or (None,))[0] == COPTER_GUIDED, 20, "GUIDED")

        def armed():
            m.mav.command_long_send(m.target_system, m.target_component, mav.MAV_CMD_COMPONENT_ARM_DISARM, 0, 1, 0, 0, 0, 0, 0, 0)
            st = self.mode(2)
            return st and st[1]
        self.wait(armed, 120, "arm")
        m.mav.command_long_send(m.target_system, m.target_component, mav.MAV_CMD_NAV_TAKEOFF, 0, 0, 0, 0, 0, 0, 0, 10)

        def alt():
            p = m.recv_match(type="GLOBAL_POSITION_INT", blocking=True, timeout=2)
            return p is not None and p.relative_alt > 8000
        self.wait(alt, 60, "climb to 10 m")
        # Hover in GUIDED (FS_OPTIONS 0: the GCS failsafe applies in every mode). SITL's RC
        # throttle sits at minimum, so a pilot mode such as LOITER would descend and land.
        # Hold for longer than the GCS timeout: with the relay up, no failsafe.
        t_hold = time.time()
        while time.time() - t_hold < GCS_TIMEOUT_S + 3:
            st = self.mode()
            self.assertEqual(st[0], COPTER_GUIDED, "failsafe fired while the relay was up")
        p = m.recv_match(type="GLOBAL_POSITION_INT", blocking=True, timeout=3)
        self.assertGreater(p.relative_alt, 8000, "still airborne when the relay is cut")

        self.__class__.relay.kill()  # the companion dies: no clean close, as on a lost cellular link
        cut = time.time()
        st = self.wait(lambda: (lambda s: s if s and s[0] in (COPTER_SMART_RTL, COPTER_RTL, COPTER_LAND) else None)(self.mode()),
                       GCS_TIMEOUT_S + 20, "the GCS failsafe after the relay was cut")
        reaction = time.time() - cut
        server_saw = self.wait(lambda: (lambda x: x if not x["link"]["connected"] else None)(self.device()), 40, "server to notice")
        print("\n  relay killed: vehicle entered mode %d after %.1f s (FS_GCS_TIMEOUT %d s); server marked the link down (%s)" %
              (st[0], reaction, GCS_TIMEOUT_S, server_saw["link"]["lastDisconnectReason"]))
        self.assertLess(reaction, GCS_TIMEOUT_S + 10)
        self.wait(lambda: not (self.mode() or (0, True))[1], 240, "land and disarm")

        # Reconnect: the relay comes back and carries the vehicle again.
        self.__class__.start_relay()
        t0 = time.time()
        self.wait(lambda: (lambda x: x if x["link"]["connected"] else None)(self.device()),
                  60, "relay reconnect")
        print("  relay restarted: link up again in %.1f s" % (time.time() - t0))


if __name__ == "__main__":
    unittest.main()
