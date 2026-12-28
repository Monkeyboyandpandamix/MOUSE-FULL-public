"""Lost-link route retrace against ArduPlane SITL (opt-in; flies the SIMULATED plane).

Skipped unless MOUSE_SITL_PLANE_CONNECTION is set and MOUSE_SITL_FLY=1, and
skipped when the vehicle on that link is not an ArduPlane fixed-wing. Never
point it at a real aircraft.

What it does, the way POST /api/mavlink/failsafe/lost-link does it for a plane
(action "retrace_then_rtl"):
  1. uploads an L-shaped mission with the real planner bridge
     (scripts/mavlink_mission.py): takeoff, A (600 m north), B (700 m east of A),
     C (700 m north of B);
  2. reads the raw mission with scripts/mavlink_retrace_mission.py, builds the
     return path with server/services/retrace.ts (tests/sitl/lost_link_plan.ts)
     and writes it back through the same bridge (refuses armed, verifies the
     read-back), then sets the plan's parameters (FS_GCS_ENABL, FS_LONG_TIMEOUT,
     FS_LONG_ACTN = 1, RTL_AUTOLAND = 4) and reads them back;
  3. runs the real telemetry stream (scripts/mavlink_telemetry_stream.py) as the
     ground station's heartbeat on a second link, flies the mission in AUTO and
     cuts the stream on the leg B -> C.

Expected: ArduPlane's own GCS failsafe switches to RTL, RTL_AUTOLAND 4 rejoins
the return path ("Return path started"), the plane flies back past B and A
(not the straight line home, which passes ~250 m from B) and circles over home.

Links (SITL instance N listens on 5760+10N, 5762+10N, 5763+10N):
  MOUSE_SITL_PLANE_CONNECTION  test's commands       (e.g. tcp:127.0.0.1:6210 for -I45)
  MOUSE_SITL_PLANE_HEARTBEAT   telemetry stream/GCS  (e.g. tcp:127.0.0.1:6212)
  MOUSE_SITL_PLANE_BRIDGE      mission bridges       (e.g. tcp:127.0.0.1:6213)
The commanding link uses MAVLink system id 250 and never sends HEARTBEAT.
"""
import json
import math
import os
import pathlib
import shutil
import subprocess
import sys
import threading
import time
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
CONN = os.environ.get("MOUSE_SITL_PLANE_CONNECTION")
FLY = os.environ.get("MOUSE_SITL_FLY") == "1"
HB_LINK = os.environ.get("MOUSE_SITL_PLANE_HEARTBEAT", "tcp:127.0.0.1:5762")
# SITL's TCP serial ports take one client each: the bridges get their own.
BRIDGE_LINK = os.environ.get("MOUSE_SITL_PLANE_BRIDGE", "tcp:127.0.0.1:5763")
TIME_SCALE = float(os.environ.get("MOUSE_SITL_TIME_SCALE", "1"))

PLANE_AUTO, PLANE_RTL = 10, 11
MAV_TYPE_FIXED_WING = 1
GCS_TIMEOUT_S = 5
ALT = 80


def metres_between(a, b):
    lat = math.radians((a[0] + b[0]) / 2)
    return math.hypot((a[0] - b[0]) * 111_320, (a[1] - b[1]) * 111_320 * math.cos(lat))


def offset(origin, north_m, east_m):
    lat = origin[0] + north_m / 111_320
    lng = origin[1] + east_m / (111_320 * math.cos(math.radians(origin[0])))
    return (lat, lng)


def distance_to_segment(p, a, b):
    """Metres from p to segment a-b (flat earth, fine over a few km)."""
    lat0 = math.radians(a[0])
    to_xy = lambda q: ((q[1] - a[1]) * 111_320 * math.cos(lat0), (q[0] - a[0]) * 111_320)
    px, py = to_xy(p)
    bx, by = to_xy(b)
    t = max(0.0, min(1.0, (px * bx + py * by) / (bx * bx + by * by)))
    return math.hypot(px - t * bx, py - t * by)


def run_bridge(script, args, stdin=None, timeout=180):
    p = subprocess.run([sys.executable, str(ROOT / "scripts" / script), *args], cwd=str(ROOT / "scripts"),
                       input=None if stdin is None else json.dumps(stdin), capture_output=True, text=True, timeout=timeout)
    try:
        return json.loads(p.stdout.strip() or "{}")
    except ValueError:
        return {"success": False, "error": p.stdout + p.stderr}


@unittest.skipUnless(CONN and FLY, "needs MOUSE_SITL_PLANE_CONNECTION and MOUSE_SITL_FLY=1 (simulated ArduPlane flight)")
class PlaneLostLinkRetraceTest(unittest.TestCase):
    def setUp(self):
        from pymavlink import mavutil
        self.mavutil = mavutil
        self.m = mavutil.mavlink_connection(CONN, source_system=250, autoreconnect=False)
        hb = self.m.wait_heartbeat(timeout=30 * TIME_SCALE)
        self.assertIsNotNone(hb, "no heartbeat from SITL")
        if hb.autopilot != mavutil.mavlink.MAV_AUTOPILOT_ARDUPILOTMEGA or hb.type != MAV_TYPE_FIXED_WING:
            self.m.close()
            self.skipTest(f"not an ArduPlane fixed-wing (autopilot {hb.autopilot}, MAV_TYPE {hb.type})")
        if not shutil.which("npx"):
            self.m.close()
            self.skipTest("npx (Node) is needed to run the server's plan code")
        self.mav_type = hb.type
        self.stream = None

    def tearDown(self):
        if self.stream:
            if self.stream.poll() is None:
                self.stream.kill()
            self.stream.wait()
            self.stream.stdout.close()
        self.m.close()

    # -- helpers -------------------------------------------------------------------
    def set_param(self, name, value):
        for _ in range(5):
            self.m.mav.param_set_send(self.m.target_system, self.m.target_component, name.encode(), float(value),
                                      self.mavutil.mavlink.MAV_PARAM_TYPE_REAL32)
            msg = self.m.recv_match(type="PARAM_VALUE", blocking=True, timeout=3 * TIME_SCALE)
            while msg is not None and msg.param_id != name:
                msg = self.m.recv_match(type="PARAM_VALUE", blocking=True, timeout=3 * TIME_SCALE)
            if msg is not None and abs(msg.param_value - value) < 1e-3:
                return
        self.fail(f"could not set {name}={value}")

    def get_param(self, name):
        for _ in range(3):
            self.m.mav.param_request_read_send(self.m.target_system, self.m.target_component, name.encode(), -1)
            deadline = time.time() + 5 * TIME_SCALE
            while time.time() < deadline:
                msg = self.m.recv_match(type="PARAM_VALUE", blocking=True, timeout=1)
                if msg is not None and msg.param_id == name:
                    return msg.param_value
        self.fail(f"no value for {name}")

    def set_mode(self, mode):
        self.m.mav.command_long_send(self.m.target_system, self.m.target_component,
                                     self.mavutil.mavlink.MAV_CMD_DO_SET_MODE, 0, 1, mode, 0, 0, 0, 0, 0)
        self.wait(lambda: self.mode == mode, 20, f"mode {mode}")

    def pump(self, timeout=0.5):
        msg = self.m.recv_match(blocking=True, timeout=timeout)
        while msg is not None:
            t = msg.get_type()
            if t == "HEARTBEAT" and msg.get_srcSystem() == self.m.target_system and msg.autopilot != 8:
                if msg.custom_mode != self.mode:
                    self.modes.append((round(time.time() - self.t0, 1), msg.custom_mode))
                self.mode = msg.custom_mode
                self.armed = bool(msg.base_mode & 128)
            elif t == "GLOBAL_POSITION_INT":
                self.pos = (msg.lat / 1e7, msg.lon / 1e7)
                self.rel_alt = msg.relative_alt / 1000.0
                self.track.append(self.pos)
            elif t == "MISSION_CURRENT":
                self.mission_seq = msg.seq
            elif t == "STATUSTEXT":
                self.texts.append(msg.text)
            msg = self.m.recv_match(blocking=False)

    def wait(self, cond, seconds, what):
        deadline = time.time() + seconds * TIME_SCALE
        while time.time() < deadline:
            self.pump()
            if cond():
                return
        self.fail(f"timed out waiting for {what}: mode {self.mode}, armed {self.armed}, position {self.pos}, "
                  f"alt {self.rel_alt:.1f} m, last messages {self.texts[-8:]}")

    def plan(self, payload):
        p = subprocess.run(["npx", "tsx", str(ROOT / "tests" / "sitl" / "lost_link_plan.ts")], cwd=str(ROOT),
                           input=json.dumps(payload), capture_output=True, text=True, timeout=180)
        self.assertEqual(p.returncode, 0, p.stderr[-2000:])
        out = json.loads(p.stdout.strip().splitlines()[-1])
        self.assertNotIn("error", out, out.get("error"))
        return out

    # -- test ------------------------------------------------------------------------
    def test_lost_ground_link_flies_the_return_path_home(self):
        self.mode, self.armed, self.pos, self.rel_alt, self.track, self.texts = None, False, None, 0.0, [], []
        self.modes, self.mission_seq, self.t0 = [], None, time.time()
        self.m.mav.request_data_stream_send(self.m.target_system, self.m.target_component,
                                            self.mavutil.mavlink.MAV_DATA_STREAM_ALL, 4, 1)
        self.wait(lambda: self.pos is not None and self.mode is not None and abs(self.pos[0]) + abs(self.pos[1]) > 1e-3,
                  120, "a GPS position")
        home = self.pos
        a = offset(home, 600, 0)
        b = offset(home, 600, 700)
        c = offset(home, 1300, 700)

        # The ground station: the real telemetry stream on its own link, running from the start.
        self.stream = subprocess.Popen(
            [sys.executable, str(ROOT / "scripts" / "mavlink_telemetry_stream.py"), "--connection", HB_LINK, "--rate-hz", "1"],
            cwd=str(ROOT / "scripts"), stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
        first = json.loads(self.stream.stdout.readline())
        self.assertEqual(first.get("type"), "ready", first)
        # Keep reading its output: a full pipe would block the stream and stop its heartbeats.
        threading.Thread(target=lambda: [None for _ in self.stream.stdout], daemon=True).start()

        # 1. The operator's mission, uploaded by the planner bridge.
        wps = [{"action": "takeoff", "lat": home[0], "lng": home[1], "altitude": 50, "actionParams": {"pitch": 15}}]
        wps += [{"action": "flythrough", "lat": p[0], "lng": p[1], "altitude": ALT} for p in (a, b, c)]
        up = run_bridge("mavlink_mission.py", ["upload", "--connection", BRIDGE_LINK], {"waypoints": wps})
        self.assertTrue(up.get("success"), up)

        # 2. What the route does for a plane: read raw, build, write back verified, then the parameters.
        read = run_bridge("mavlink_retrace_mission.py", ["read", "--connection", BRIDGE_LINK])
        self.assertTrue(read.get("success"), read)
        operator_items = read["items"]
        out = self.plan({
            "autopilot": "ardupilot", "mavType": self.mav_type,
            "options": {"action": "retrace_then_rtl", "gcsTimeoutS": GCS_TIMEOUT_S, "rcLoss": False},
            "items": operator_items, "home": read["home"],
            "wpRadius": self.get_param("WP_RADIUS"), "loiterRadius": self.get_param("WP_LOITER_RAD"),
        })
        self.assertEqual(out["plan"]["retraceMethod"], "plane-return-path")
        self.assertEqual([round(p["lat"], 5) for p in out["points"]], [round(c[0], 5), round(b[0], 5), round(a[0], 5)])
        wrote = run_bridge("mavlink_retrace_mission.py", ["write", "--connection", BRIDGE_LINK],
                           {"expected": operator_items, "items": out["mission"]})
        self.assertTrue(wrote.get("success") and wrote.get("verified"), wrote)
        self.assertEqual(len(wrote["items"]), len(operator_items) + 5, "DO_RETURN_PATH_START, C, B, A, loiter over home")
        for name, value in out["plan"]["params"].items():
            self.set_param(name, value)

        # 3. Fly the mission from the takeoff.
        self.m.mav.command_long_send(self.m.target_system, self.m.target_component,
                                     self.mavutil.mavlink.MAV_CMD_DO_SET_MISSION_CURRENT, 0, 1, 1, 0, 0, 0, 0, 0)
        self.set_mode(PLANE_AUTO)
        self.wait(lambda: self.mission_seq == 1, 10, "mission at the takeoff item")
        self.wait(lambda: self._arm(), 120, "arm")
        self.wait(lambda: self.rel_alt > 40, 120, "climb out")
        # On the leg B -> C, 300 m past B.
        self.wait(lambda: self.mission_seq == 4 and metres_between(self.pos, b) > 300, 240, "the leg B -> C")

        self.stream.kill()
        cut = time.time()
        cut_pos = self.pos
        k = len(self.modes)
        # RTL can last less than one heartbeat before RTL_AUTOLAND 4 switches to AUTO: read the history.
        self.wait(lambda: any(m == PLANE_RTL for _, m in self.modes[k:]) or any("GCS Failsafe On" in t for t in self.texts[-5:]),
                  GCS_TIMEOUT_S + 15, "RTL after the ground link was cut")
        rtl_s = time.time() - cut
        self.wait(lambda: self.mode == PLANE_AUTO and any("Return path started" in t for t in self.texts[-10:]), 15,
                  "AUTO on the return path (RTL_AUTOLAND 4)")
        self.track = []
        loiter_seq = len(wrote["items"]) - 1
        self.wait(lambda: self.mission_seq == loiter_seq and metres_between(self.pos, home) < 250, 300,
                  "the loiter over home at the end of the return path")
        # Let it settle into the circle (it overshoots home on arrival at ~22 m/s).
        settle = time.time() + 90 * TIME_SCALE
        while time.time() < settle:
            self.pump()

        closest_b = min(metres_between(p, b) for p in self.track)
        closest_a = min(metres_between(p, a) for p in self.track)
        direct_b = distance_to_segment(b, cut_pos, home)
        direct_a = distance_to_segment(a, cut_pos, home)
        circling = [metres_between(p, home) for p in self.track[-120:]]  # the last ~30 s
        print(f"\n  RTL {rtl_s:.1f} s after the cut; modes {self.modes}; closest pass to B {closest_b:.0f} m "
              f"(straight line home passes {direct_b:.0f} m away), to A {closest_a:.0f} m ({direct_a:.0f} m); "
              f"over home at {min(circling):.0f}-{max(circling):.0f} m; texts {[t for t in self.texts if 'eturn' in t]}")
        self.assertLess(rtl_s, (GCS_TIMEOUT_S + 10) * TIME_SCALE)
        self.assertLess(closest_b, 100, "did not fly back past B")
        self.assertLess(closest_a, 100, "did not fly back past A")
        self.assertGreater(direct_b, 150, "test geometry: the straight line home must miss B")
        self.assertLess(max(circling), 200, "not circling over home")
        self.assertTrue(self.armed, "still flying (circling) at the end")

    def _arm(self):
        if not self.armed:
            self.m.mav.command_long_send(self.m.target_system, self.m.target_component,
                                         self.mavutil.mavlink.MAV_CMD_COMPONENT_ARM_DISARM, 0, 1, 0, 0, 0, 0, 0, 0)
            self.pump(1)
        return self.armed


if __name__ == "__main__":
    unittest.main()
