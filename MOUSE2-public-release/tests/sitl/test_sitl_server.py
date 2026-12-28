"""End-to-end: the M.O.U.S.E. server driving ArduCopter or PX4 SITL (opt-in;
flies the SIMULATED vehicle).

Needs, besides MOUSE_SITL_CONNECTION and MOUSE_SITL_FLY=1:
  MOUSE_SITL_SERVER_URL    e.g. http://127.0.0.1:5077 (a scratch server whose
                           PYTHON_PATH has pymavlink)
  MOUSE_SITL_SERVER_CREDS  path to that server's data/bootstrap_credentials.txt
                           (the admin line is used; never point this at a real
                           deployment's accounts)

A thread plays the onboard process: it reads the SITL vehicle's position on the
monitor link and POSTs it to /api/flight-logs, which is what triggers the
server-side geofence enforcer.
"""
import json
import math
import os
import threading
import time
import unittest
import urllib.request

import sys
sys.path.insert(0, os.path.dirname(__file__))
from test_sitl_bridges import CONN, FLY, MONITOR, TIME_SCALE, is_px4  # noqa: E402
from test_sitl_stabilization import CentredSticks  # noqa: E402
from test_sitl_stabilization import Telemetry as _StabTelemetry  # noqa: E402


def dist_m(lat1, lng1, lat2, lng2):
    dn = (lat2 - lat1) * 111_320.0
    de = (lng2 - lng1) * 111_320.0 * math.cos(math.radians(lat1))
    return math.hypot(dn, de)


class Telemetry(_StabTelemetry):
    """The stabilization test's monitor plus AMSL altitude and a lock for the poster thread.
    (The STAB-1 rewrite of test_sitl_stabilization.py dropped dist_m, amsl and lock, which this
    test imported: it failed to import until audit pass 6.)"""

    def __init__(self, conn):
        self.lock = threading.Lock()
        self.amsl = None
        super().__init__(conn)

    def pump(self, seconds):
        end = time.time() + seconds
        while time.time() < end:
            m = self.mav.recv_match(blocking=True, timeout=0.1)
            if m is None:
                continue
            t = m.get_type()
            with self.lock:
                if t == "GLOBAL_POSITION_INT":
                    self.rel_alt = m.relative_alt / 1000.0
                    if m.lat or m.lon:
                        self.lat, self.lng = m.lat / 1e7, m.lon / 1e7
                        self.amsl = m.alt / 1000.0
                elif t == "ATTITUDE":
                    self.att = (math.degrees(m.roll), math.degrees(m.pitch))
                elif t == "VFR_HUD":
                    self.groundspeed = m.groundspeed
                elif (t == "HEARTBEAT" and m.get_srcSystem() == self.mav.target_system
                      and m.autopilot != self.mavutil.mavlink.MAV_AUTOPILOT_INVALID):
                    self.armed = bool(m.base_mode & self.mavutil.mavlink.MAV_MODE_FLAG_SAFETY_ARMED)
                    self.mode = self.mav.flightmode

URL = os.environ.get("MOUSE_SITL_SERVER_URL", "").rstrip("/")
# A third SITL port (SERIAL2) for the server's telemetry stream; 5760 carries
# commands and 5762 the test's own monitor.
STREAM_CONN = os.environ.get("MOUSE_SITL_STREAM_CONNECTION", "tcp:127.0.0.1:5763")
CREDS = os.environ.get("MOUSE_SITL_SERVER_CREDS", "")


def api(method, path, token=None, body=None, timeout=40):
    req = urllib.request.Request(URL + path, method=method,
                                 data=None if body is None else json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json", **({"x-session-token": token} if token else {})})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")


@unittest.skipUnless(CONN and FLY and URL and CREDS, "set MOUSE_SITL_SERVER_URL and MOUSE_SITL_SERVER_CREDS too")
class ServerEndToEnd(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        user, password = next(l.strip().split(":", 1) for l in open(CREDS) if l.startswith("admin:"))
        status, body = api("POST", "/api/auth/login", body={"username": user, "password": password})
        assert status == 200 and body.get("sessionToken"), (status, {k: v for k, v in body.items() if k != "sessionToken"})
        cls.token = body["sessionToken"]
        cls.sticks = CentredSticks()
        cls.tel = Telemetry(MONITOR)
        cls.tel.wait_for(lambda: cls.tel.lat is not None, 20, "position")
        # Earlier SITL tests upload and enable an onboard fence around the
        # default home; ArduCopter then refuses go-to targets outside it. Turn
        # it off so this test exercises the SERVER's geofence; restored below.
        cls.px4 = is_px4()
        if not cls.px4:  # PX4 has no FENCE_ENABLE; no onboard fence is uploaded there
            cls.tel.set_param("FENCE_ENABLE", 0)
        cls.drone_id = None
        cls.posting = threading.Event()
        cls.post_errors = []
        threading.Thread(target=cls.poster, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.posting.clear()
        if not cls.px4:
            cls.tel.set_param("FENCE_ENABLE", 1)
        cls.tel.close()
        cls.sticks.close()

    @classmethod
    def poster(cls):
        """The onboard process: flight-log rows at 2 Hz while posting is set."""
        while True:
            if cls.posting.is_set() and cls.tel.lat is not None:
                with cls.tel.lock:
                    row = {"droneId": cls.drone_id, "timestamp": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                           "latitude": cls.tel.lat, "longitude": cls.tel.lng,
                           # AMSL, as GLOBAL_POSITION_INT.alt; the zone is relative to home.
                           "altitude": cls.tel.amsl, "relativeAltitude": cls.tel.rel_alt,
                           "armed": bool(cls.tel.armed), "flightMode": cls.tel.mode}
                status, body = api("POST", "/api/flight-logs", cls.token, row, timeout=10)
                if status != 200:
                    cls.post_errors.append((status, body))
            time.sleep(0.5)

    def make_drone(self):
        """A drone with a 60 m inclusion zone (cap 50 m above home, "hover" -> hold)
        centred where the vehicle sits now (call once armed: SITL's home is wherever it arms)."""
        self.tel.pump(0.5)
        self.home = (self.tel.lat, self.tel.lng)
        self.assertTrue(self.home[0] and self.home[1], f"no valid position for the zone centre: {self.home}")
        status, drone = api("POST", "/api/drones", self.token, {
            "name": "SITL", "callsign": "SITL-1", "connectionString": CONN, "geofenceEnabled": True,
            "geofenceData": [{"id": "home60", "name": "Home 60 m", "type": "circle", "kind": "inclusion",
                              "center": {"lat": self.home[0], "lng": self.home[1]}, "radiusMeters": 60,
                              "altitudeMax": 50, "action": "hover"}],
        })
        self.assertIn(status, (200, 201), drone)
        type(self).drone_id = drone["id"]
        self.addCleanup(api, "DELETE", f"/api/drones/{drone['id']}", self.token)
        return drone["id"]

    def command(self, command_type, **payload):
        status, body = api("POST", "/api/commands/dispatch", self.token,
                           {"commandType": command_type, "payload": payload, "connectionString": CONN, "timeoutMs": 20000})
        return status, body

    def fly_out_expect_hold_then_abort(self, feed):
        """feed: "poster" (onboard process posts flight logs) or "stream" (server stream)."""
        tel = self.tel
        self.sticks.throttle = 1000
        self.assertEqual(self.command("guided")[0], 200)
        deadline = time.time() + 120 * TIME_SCALE
        while True:
            status, body = self.command("arm")
            if status == 200 and body.get("success"):
                break
            if time.time() > deadline:
                self.fail(f"arm via server never accepted: {status} {body}")
            time.sleep(3)
        # Centre the zone only once armed: arming needs a settled position, and
        # on a freshly started SITL the position read earlier can predate GPS
        # lock (seen as a false breach right after takeoff).
        self.make_drone()
        status, body = self.command("takeoff", altitude=15)
        self.assertEqual(status, 200, body)
        tel.wait_for(lambda: (tel.rel_alt or 0) > 13, 60, "climb")
        self.sticks.throttle = 1500

        if feed == "poster":
            self.posting.set()
        else:
            status, body = api("POST", "/api/telemetry/streams", self.token,
                               {"droneId": self.drone_id, "connectionString": STREAM_CONN})
            self.assertEqual(status, 200, body)
            self.addCleanup(api, "DELETE", f"/api/telemetry/streams/{self.drone_id}", self.token)
        # Inside the zone, hundreds of metres AMSL but 15 m above home: no
        # breach expected. "guided" is GUIDED on ArduPilot and Hold (LOITER) on
        # PX4, which flies its takeoff in TAKEOFF first.
        idle_mode = "LOITER" if self.px4 else "GUIDED"
        tel.wait_for(lambda: tel.mode == idle_mode, 30, f"{idle_mode} after takeoff")
        tel.pump(5 * TIME_SCALE)
        self.assertEqual(tel.mode, idle_mode, "no false breach from an AMSL altitude")
        if feed == "stream":
            status, body = api("GET", "/api/telemetry/streams", self.token)
            st = next(x for x in body["streams"] if x["droneId"] == self.drone_id)
            self.assertGreater(st["rows"], 5, st)

        # Fly north out of the 60 m zone; the server must stop the vehicle.
        target = {"lat": self.home[0] + 150 / 111_320.0, "lng": self.home[1]}
        mav = tel.mavutil.mavlink
        # PX4 reads the altitude as AMSL whatever the frame: NaN keeps the current one.
        tel.mav.mav.command_int_send(
            tel.mav.target_system, 1, mav.MAV_FRAME_GLOBAL_RELATIVE_ALT_INT, mav.MAV_CMD_DO_REPOSITION, 0, 0,
            -1, 1, 0, float("nan"), int(target["lat"] * 1e7), int(target["lng"] * 1e7), float("nan") if self.px4 else 15)
        if self.px4:
            # The go-to already flies in Hold (LOITER), so the mode cannot show
            # the server's hold; stopping well short of the 150 m target does
            # (without the hold the vehicle flies on to the target).
            tel.wait_for(lambda: (tel.groundspeed or 0) > 3, 60, "moving towards the target")
            tel.wait_for(lambda: (tel.groundspeed or 99) < 0.5, 90, "server geofence hold (stopped)")
        else:
            tel.wait_for(lambda: tel.mode == "BRAKE", 60, "server geofence hold (BRAKE)")
            tel.wait_for(lambda: (tel.groundspeed or 99) < 0.5, 20, "stopped")
        stopped_at = dist_m(self.home[0], self.home[1], tel.lat, tel.lng)
        print(f"\n[server e2e, {feed}] geofence hold engaged; stopped {stopped_at:.1f} m from home (zone radius 60 m)", flush=True)
        self.assertLess(stopped_at, 90, "stopped within the zone's overshoot margin")

        # Abort through the server: LAND, descend, disarm.
        status, body = self.command("abort")
        self.assertEqual(status, 200, body)
        self.assertTrue(body.get("success"), body)
        tel.wait_for(lambda: tel.mode == "LAND", 15, "abort -> LAND")
        self.posting.clear()
        self.sticks.throttle = 1000
        tel.wait_for(lambda: tel.armed is False, 120, "landed and disarmed")
        self.assertEqual(self.post_errors, [], "flight-log posts were accepted")

    def test_a_geofence_from_onboard_flight_log_posts(self):
        self.fly_out_expect_hold_then_abort("poster")

    def test_b_geofence_from_server_telemetry_stream(self):
        """RI-GEO-FEED: no external poster; the server's own stream feeds the fence."""
        self.fly_out_expect_hold_then_abort("stream")

if __name__ == "__main__":
    unittest.main()
