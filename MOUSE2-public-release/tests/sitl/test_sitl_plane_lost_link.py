"""Lost-link on ArduPlane SITL, through the app (opt-in; flies the SIMULATED aircraft).

What the app does for a Plane: POST /api/mavlink/failsafe/lost-link (server/routes/lostLink.ts,
server/services/lostLink.ts) writes FS_GCS_ENABL 1, FS_LONG_TIMEOUT, FS_LONG_ACTN 1 (RTL) and,
with RC loss, THR_FAILSAFE 1. With the plain "rtl" action the app reports
retraceSupported=false and says the aircraft returns home directly (the opt-in route retrace,
"retrace_then_rtl", is tested by test_sitl_lost_link_plane.py). This test checks that
claim in flight: the server's own telemetry stream is the ground station's heartbeat, the
aircraft flies an L (corner CORNER_M north, then CORNER_M east) and loiters; then the stream is
stopped through the API (which is what losing the link looks like to the aircraft). Expected:
RTL within FS_LONG_TIMEOUT + margin, a straight return that does NOT pass the corner of the L,
and a loiter around home (ArduPlane's RTL does not land unless RTL_AUTOLAND is set).

Needs ArduPlane SITL (e.g. build/sitl/bin/arduplane --model plane -I38 --defaults
Tools/autotest/models/plane.parm) and a scratch server as for test_sitl_server.py:
  MOUSE_SITL_FLY=1
  MOUSE_SITL_PLANE_CONNECTION  SERIAL0, used by the server's bridges (e.g. tcp:127.0.0.1:6140)
  MOUSE_SITL_PLANE_MONITOR     SERIAL1, this test's own link (e.g. tcp:127.0.0.1:6142);
                               system id 250, never sends HEARTBEAT (not a ground station)
  MOUSE_SITL_PLANE_STREAM      SERIAL2, the server's telemetry stream (e.g. tcp:127.0.0.1:6143)
  MOUSE_SITL_PLANE_RC_PORT     SITL RC input UDP port (5501 + 10 * instance)
  MOUSE_SITL_SERVER_URL, MOUSE_SITL_SERVER_CREDS
"""
import json
import math
import os
import socket
import struct
import threading
import time
import unittest
import urllib.error
import urllib.parse
import urllib.request

FLY = os.environ.get("MOUSE_SITL_FLY") == "1"
CONN = os.environ.get("MOUSE_SITL_PLANE_CONNECTION", "")
MONITOR = os.environ.get("MOUSE_SITL_PLANE_MONITOR", "")
STREAM = os.environ.get("MOUSE_SITL_PLANE_STREAM", "")
RC_PORT = int(os.environ.get("MOUSE_SITL_PLANE_RC_PORT", "5501"))
URL = os.environ.get("MOUSE_SITL_SERVER_URL", "").rstrip("/")
CREDS = os.environ.get("MOUSE_SITL_SERVER_CREDS", "")
WALL = float(os.environ.get("MOUSE_SITL_WALL_SCALE", "1"))

PLANE_CIRCLE, PLANE_FBWA, PLANE_RTL, PLANE_LOITER, PLANE_TAKEOFF, PLANE_GUIDED, PLANE_AUTOLAND = 1, 5, 11, 12, 13, 15, 26
CORNER_M = 600.0
CRUISE_ALT = 80.0
ARRIVED_M = 150.0  # a plane orbits its target (WP_LOITER_RAD 80 m in plane.parm)


def metres_between(a, b):
    lat = math.radians((a[0] + b[0]) / 2)
    return math.hypot((a[0] - b[0]) * 111_320, (a[1] - b[1]) * 111_320 * math.cos(lat))


def offset(origin, north_m, east_m):
    return (origin[0] + north_m / 111_320, origin[1] + east_m / (111_320 * math.cos(math.radians(origin[0]))))


def segment_distance(p, a, b):
    """Metres from p to the segment a-b (flat earth, fine at this scale)."""
    def xy(q):
        return ((q[0] - a[0]) * 111_320, (q[1] - a[1]) * 111_320 * math.cos(math.radians(a[0])))
    px, py = xy(p)
    bx, by = xy(b)
    t = max(0.0, min(1.0, (px * bx + py * by) / max(1e-9, bx * bx + by * by)))
    return math.hypot(px - t * bx, py - t * by)


def api(method, path, token=None, body=None, timeout=60):
    req = urllib.request.Request(URL + path, method=method,
                                 data=None if body is None else json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json", **({"x-session-token": token} if token else {})})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")


class Rc:
    """SITL RC input: sticks centred, throttle low (above THR_FS_VALUE, so no RC failsafe),
    mode channel (8) fixed so the switch never changes the mode."""

    def __init__(self):
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.stop = threading.Event()
        self.thread = threading.Thread(target=self.run, daemon=True)
        self.thread.start()

    def run(self):
        while not self.stop.is_set():
            self.sock.sendto(struct.pack("<8H", 1500, 1500, 1000, 1500, 1500, 1500, 1500, 1500), ("127.0.0.1", RC_PORT))
            time.sleep(0.02)

    def close(self):
        self.stop.set()
        self.thread.join(timeout=1)
        self.sock.close()


@unittest.skipUnless(FLY and CONN and MONITOR and STREAM and URL and CREDS,
                     "needs MOUSE_SITL_FLY=1, MOUSE_SITL_PLANE_{CONNECTION,MONITOR,STREAM}, MOUSE_SITL_SERVER_URL/_CREDS")
class PlaneLostLinkTest(unittest.TestCase):
    def setUp(self):
        from pymavlink import mavutil
        self.mavutil = mavutil
        user, password = next(l.strip().split(":", 1) for l in open(CREDS) if l.startswith("admin:"))
        status, body = api("POST", "/api/auth/login", body={"username": user, "password": password})
        self.assertEqual(status, 200)
        self.token = body["sessionToken"]
        self.rc = Rc()
        # SITL opens SERIAL1/2 only once something has connected to SERIAL0.
        first = mavutil.mavlink_connection(CONN, autoreconnect=False)
        self.assertIsNotNone(first.wait_heartbeat(timeout=60 * WALL), "no heartbeat on SERIAL0")
        first.close()
        time.sleep(1)
        self.m = mavutil.mavlink_connection(MONITOR, source_system=250, autoreconnect=True)
        self.assertIsNotNone(self.m.wait_heartbeat(timeout=60 * WALL), "no heartbeat on the monitor link")
        self.m.mav.request_data_stream_send(self.m.target_system, self.m.target_component,
                                            mavutil.mavlink.MAV_DATA_STREAM_ALL, 4, 1)
        self.mode, self.armed, self.pos, self.rel_alt, self.track, self.texts = None, False, None, 0.0, [], []
        self.drone_id = None

    def tearDown(self):
        if self.drone_id:
            api("DELETE", f"/api/telemetry/streams/{self.drone_id}", self.token)
        self.rc.close()
        self.m.close()

    # -- helpers ----------------------------------------------------------------------------
    def pump(self, timeout=0.5):
        msg = self.m.recv_match(blocking=True, timeout=timeout)
        while msg is not None:
            t = msg.get_type()
            if t == "HEARTBEAT" and msg.get_srcSystem() == self.m.target_system and msg.autopilot != 8:
                self.mode = msg.custom_mode
                self.armed = bool(msg.base_mode & 128)
            elif t == "GLOBAL_POSITION_INT" and (msg.lat or msg.lon):
                self.pos = (msg.lat / 1e7, msg.lon / 1e7)
                self.rel_alt = msg.relative_alt / 1000.0
                self.track.append((time.time(), self.pos, self.rel_alt, self.mode))
            elif t == "STATUSTEXT":
                self.texts.append((time.time(), msg.text))
            msg = self.m.recv_match(blocking=False)

    def wait(self, cond, seconds, what):
        deadline = time.time() + seconds * WALL
        while time.time() < deadline:
            self.pump()
            if cond():
                return
        self.fail(f"timed out waiting for {what}: mode {self.mode}, armed {self.armed}, position {self.pos}, "
                  f"alt {self.rel_alt:.1f} m, last messages {[t for _, t in self.texts[-8:]]}")

    def get_param(self, name):
        for _ in range(3):
            self.m.mav.param_request_read_send(self.m.target_system, self.m.target_component, name.encode(), -1)
            deadline = time.time() + 5
            while time.time() < deadline:
                msg = self.m.recv_match(type="PARAM_VALUE", blocking=True, timeout=1)
                if msg is not None and str(msg.param_id).rstrip("\x00") == name:
                    return msg.param_value
        self.fail(f"no value for {name}")

    def set_mode(self, mode):
        self.m.mav.command_long_send(self.m.target_system, self.m.target_component,
                                     self.mavutil.mavlink.MAV_CMD_DO_SET_MODE, 0, 1, mode, 0, 0, 0, 0, 0)
        self.wait(lambda: self.mode == mode, 20, f"mode {mode}")

    def reposition(self, target, alt):
        mav = self.mavutil.mavlink
        self.m.mav.command_int_send(self.m.target_system, self.m.target_component, mav.MAV_FRAME_GLOBAL_RELATIVE_ALT_INT,
                                    mav.MAV_CMD_DO_REPOSITION, 0, 0, -1, mav.MAV_DO_REPOSITION_FLAGS_CHANGE_MODE, 0,
                                    float("nan"), int(target[0] * 1e7), int(target[1] * 1e7), alt)
        self.wait(lambda: self.pos and metres_between(self.pos, target) < ARRIVED_M, 180, f"arrival near {target}")

    # -- test -------------------------------------------------------------------------------
    def configure_fly_and_cut(self, action):
        """Steps 1-4 for one lost-link action; returns (home, corner, FS_LONG_TIMEOUT, cut time, position at the cut)."""
        self.wait(lambda: self.pos is not None and self.mode is not None, 180, "a GPS position")
        if self.armed:
            self.skipTest("the simulated aircraft is still flying from an earlier test: restart SITL (one test per start)")

        # 1. The app's lost-link route (5 s, RC loss too: the route's defaults).
        status, before = api("GET", "/api/mavlink/failsafe/lost-link?" + urllib.parse.urlencode({"connectionString": CONN, "action": action}), self.token)
        self.assertEqual(status, 200, before)
        self.assertEqual(before["vehicle"], "plane", before)
        print(f"\n  [{action}] before: configured={before['configured']} current={before['current']} gcsHeartbeat={before['gcsHeartbeat']}")
        status, applied = api("POST", "/api/mavlink/failsafe/lost-link", self.token, {"connectionString": CONN, "action": action})
        self.assertEqual(status, 200, applied)
        print(f"  applied: {applied['applied']}\n  summary: {applied['summary']}\n  notes: {applied['notes']}")
        self.assertFalse(applied["retraceSupported"])
        written = {a["name"]: a["value"] for a in applied["applied"]}
        self.assertEqual(written.get("FS_GCS_ENABL"), 1)
        self.assertEqual(written.get("FS_LONG_ACTN"), 5 if action.endswith("land") else 1)
        timeout_s = written["FS_LONG_TIMEOUT"]
        for name, value in written.items():
            self.assertAlmostEqual(self.get_param(name), value, places=3, msg=name)
        status, after = api("GET", "/api/mavlink/failsafe/lost-link?" + urllib.parse.urlencode({"connectionString": CONN, "action": action}), self.token)
        self.assertTrue(after.get("configured"), after)

        # 2. The server's telemetry stream as the ground station's heartbeat.
        status, drone = api("POST", "/api/drones", self.token, {"name": "SITL plane", "callsign": f"SITL-P-{int(time.time())}", "connectionString": CONN})
        self.assertIn(status, (200, 201), drone)
        self.drone_id = drone["id"]
        status, body = api("POST", "/api/telemetry/streams", self.token, {"droneId": self.drone_id, "connectionString": STREAM})
        self.assertEqual(status, 200, body)

        # 3. Take off and fly an L.
        self.set_mode(PLANE_TAKEOFF)
        deadline = time.time() + 180 * WALL
        while not self.armed:
            self.m.mav.command_long_send(self.m.target_system, self.m.target_component,
                                         self.mavutil.mavlink.MAV_CMD_COMPONENT_ARM_DISARM, 0, 1, 0, 0, 0, 0, 0, 0)
            self.pump(2)
            if time.time() > deadline:
                self.fail(f"never armed: {[t for _, t in self.texts[-8:]]}")
        home = self.pos
        tkoff_alt = self.get_param("TKOFF_ALT")
        self.wait(lambda: self.rel_alt > tkoff_alt - 10, 180, "takeoff climb")
        status, streams = api("GET", "/api/telemetry/streams", self.token)
        st = next(x for x in streams["streams"] if x["droneId"] == self.drone_id)
        self.assertGreater(st["rows"], 5, st)
        corner = offset(home, CORNER_M, 0)
        far = offset(home, CORNER_M, CORNER_M)
        self.reposition(corner, CRUISE_ALT)
        self.reposition(far, CRUISE_ALT)
        self.set_mode(PLANE_LOITER)
        self.pump(3)
        self.assertTrue(self.armed)

        # 4. Lose the link: stop the server's stream (its heartbeats stop).
        status, body = api("DELETE", f"/api/telemetry/streams/{self.drone_id}", self.token)
        self.assertEqual(status, 200, body)
        cut = time.time()
        cut_pos = self.pos
        self.track = []
        return home, corner, timeout_s, cut, cut_pos

    def test_plane_lost_link_returns_directly(self):
        """Plain return ("rtl"): the app writes FS_LONG_ACTN 1 (RTL) and says there is no retrace.
        (Measured 2026-12-09 with "retrace_then_rtl", which wrote the same parameters before the
        Plane route retrace was merged; that action now appends a return path instead.)"""
        home, corner, timeout_s, cut, cut_pos = self.configure_fly_and_cut("rtl")
        self.wait(lambda: self.mode not in (PLANE_LOITER, None), timeout_s + 20, "a mode change after the link loss")
        first_mode, first_s = self.mode, time.time() - cut
        self.wait(lambda: self.mode == PLANE_RTL, timeout_s + 20, "RTL after the link loss")
        rtl_s = time.time() - cut
        # 5. Watch the return for up to 150 s, then 40 s of whatever it does at home.
        self.wait(lambda: metres_between(self.pos, home) < ARRIVED_M, 150, "back near home")
        home_s = time.time() - cut
        t_home = time.time()
        while time.time() - t_home < 40 * WALL:
            self.pump()
        ret = [p for (_, p, _, m) in self.track if m == PLANE_RTL]
        closest_corner = min(metres_between(p, corner) for p in ret)
        straight = max(segment_distance(p, cut_pos, home) for (w, p, _, m) in self.track if m == PLANE_RTL and w < cut + home_s)
        tail = [(p, a) for (w, p, a, _) in self.track if w >= t_home]
        orbit = [metres_between(p, home) for p, _ in tail]
        alts = [a for _, a in tail]
        rtl_alt = self.get_param("RTL_ALTITUDE")
        result = {
            "firstModeAfterCut": first_mode, "firstChangeS": round(first_s, 1), "rtlS": round(rtl_s, 1),
            "backNearHomeS": round(home_s, 1), "closestPassToCornerM": round(closest_corner, 1),
            "cornerFromStraightLineM": round(segment_distance(corner, cut_pos, home), 1),
            "maxDeviationFromStraightLineM": round(straight, 1),
            "orbitAroundHomeM": [round(min(orbit), 1), round(max(orbit), 1)],
            "altAtHomeM": [round(min(alts), 1), round(max(alts), 1)], "RTL_ALTITUDE": rtl_alt,
            "armed": self.armed, "modeAtEnd": self.mode,
            "messages": [t for w, t in self.texts if w >= cut][:8],
        }
        print(f"  lost link: {result}", flush=True)
        self.assertEqual(self.mode, PLANE_RTL)
        self.assertTrue(self.armed, "ArduPlane's RTL loiters at home; it must not have landed or disarmed")
        self.assertLess(rtl_s, (timeout_s + 10) * WALL)
        # The app says "no retrace" for a Plane: the return is the straight line, not the L.
        self.assertGreater(closest_corner, 150, "the aircraft passed the corner: the app's 'returns directly' text is wrong")

    def test_plane_lost_link_land(self):
        """Action "land": the app writes FS_LONG_ACTN 5 (AUTOLAND, "otherwise RTL" per ArduPlane's
        parameter docs) and notes that AUTOLAND needs a takeoff direction. Measured: which mode the
        aircraft actually enters after a TAKEOFF-mode launch, and whether it lands (where)."""
        home, corner, timeout_s, cut, cut_pos = self.configure_fly_and_cut("land")
        self.wait(lambda: self.mode not in (PLANE_LOITER, None), timeout_s + 20, "a mode change after the link loss")
        first_mode, first_s = self.mode, time.time() - cut
        modes = [first_mode]
        deadline = time.time() + 360 * WALL
        while self.armed and time.time() < deadline:
            self.pump()
            if self.mode != modes[-1]:
                modes.append(self.mode)
        result = {
            "firstModeAfterCut": first_mode, "firstChangeS": round(first_s, 1), "modes": modes,
            "landed": not self.armed, "endFromHomeM": round(metres_between(self.pos, home), 1),
            "endAltM": round(self.rel_alt, 1), "afterS": round(time.time() - cut, 1),
            "closestPassToCornerM": round(min(metres_between(p, corner) for (_, p, _, _) in self.track), 1),
            "messages": [t for w, t in self.texts if w >= cut][:10],
        }
        print(f"  lost link (land): {result}", flush=True)
        self.assertIn(first_mode, (PLANE_AUTOLAND, PLANE_RTL))
        self.assertLess(first_s, (timeout_s + 10) * WALL)


if __name__ == "__main__":
    unittest.main()
