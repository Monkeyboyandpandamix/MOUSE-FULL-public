"""Lost-link route retrace on PX4 SITL (SIH), RTL_TYPE 2 (opt-in; flies the SIMULATED vehicle).

Skipped unless MOUSE_SITL_PX4_LOSTLINK=1 with MOUSE_SITL_PX4_CMD (this test's
commands, no heartbeats), MOUSE_SITL_PX4_BRIDGE (the server's bridges) and
MOUSE_SITL_PX4_GCS (the telemetry stream, the ground station's heartbeat), each
a separate PX4 MAVLink instance. Never point it at a real aircraft.

What it does, the way POST /api/mavlink/failsafe/lost-link does it for PX4
(action "retrace_then_rtl", RC loss left alone):
  1. uploads an L-shaped mission with the real planner bridge
     (scripts/mavlink_mission.py): takeoff, A, B (east of A), C (north of B);
  2. writes the plan's parameters from server/services/lostLink.ts
     (tests/sitl/lost_link_plan.ts: NAV_DLL_ACT 2, COM_DL_LOSS_T, RTL_TYPE 2)
     with the real parameter bridge (scripts/mavlink_params.py), read back;
  3. runs the real telemetry stream as the ground station, flies the mission
     and cuts the stream on the leg B -> C.

Expected: PX4's own data-link-loss failsafe enters Return, which (RTL_TYPE 2)
flies the mission backwards past B and A, not the straight line home, and lands
at home. Nothing is uploaded for the retrace: it is PX4's native behaviour.

Multicopter (sihsim_quadx) by default; fixed-wing (sihsim_airplane) with
MOUSE_SITL_PX4_LOSTLINK_SCALE=10 (distances x10, passes within 60 m).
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
ENABLED = os.environ.get("MOUSE_SITL_PX4_LOSTLINK") == "1"
CMD_LINK = os.environ.get("MOUSE_SITL_PX4_CMD", "")
BRIDGE_LINK = os.environ.get("MOUSE_SITL_PX4_BRIDGE", "")
GCS_LINK = os.environ.get("MOUSE_SITL_PX4_GCS", "")
SCALE = float(os.environ.get("MOUSE_SITL_PX4_LOSTLINK_SCALE", "1"))
TIME_SCALE = float(os.environ.get("MOUSE_SITL_TIME_SCALE", "1"))

PX4_AUTO, PX4_MISSION, PX4_RTL = 4, 4, 5
DLL_TIMEOUT_S = 5


def metres_between(a, b):
    lat = math.radians((a[0] + b[0]) / 2)
    return math.hypot((a[0] - b[0]) * 111_320, (a[1] - b[1]) * 111_320 * math.cos(lat))


def offset(origin, north_m, east_m):
    lat = origin[0] + north_m / 111_320
    lng = origin[1] + east_m / (111_320 * math.cos(math.radians(origin[0])))
    return (lat, lng)


def distance_to_segment(p, a, b):
    lat0 = math.radians(a[0])
    to_xy = lambda q: ((q[1] - a[1]) * 111_320 * math.cos(lat0), (q[0] - a[0]) * 111_320)
    px, py = to_xy(p)
    bx, by = to_xy(b)
    t = max(0.0, min(1.0, (px * bx + py * by) / (bx * bx + by * by)))
    return math.hypot(px - t * bx, py - t * by)


def run_bridge(script, args, stdin=None, timeout=120):
    p = subprocess.run([sys.executable, str(ROOT / "scripts" / script), *args], cwd=str(ROOT / "scripts"),
                       input=None if stdin is None else json.dumps(stdin), capture_output=True, text=True, timeout=timeout)
    try:
        return json.loads(p.stdout.strip().splitlines()[-1] if p.stdout.strip() else "{}")
    except ValueError:
        return {"success": False, "error": p.stdout + p.stderr}


@unittest.skipUnless(ENABLED and CMD_LINK and BRIDGE_LINK and GCS_LINK,
                     "needs MOUSE_SITL_PX4_LOSTLINK=1, MOUSE_SITL_PX4_CMD, MOUSE_SITL_PX4_BRIDGE, MOUSE_SITL_PX4_GCS")
class Px4LostLinkRetraceTest(unittest.TestCase):
    def setUp(self):
        from pymavlink import mavutil
        self.mavutil = mavutil
        if not shutil.which("npx"):
            self.skipTest("npx (Node) is needed to run the server's plan code")
        self.m = mavutil.mavlink_connection(CMD_LINK, source_system=250, autoreconnect=False)
        hb = None
        deadline = time.time() + 30
        while time.time() < deadline:
            hb = self.m.recv_match(type="HEARTBEAT", blocking=True, timeout=2)
            if hb is not None and hb.autopilot == mavutil.mavlink.MAV_AUTOPILOT_PX4:
                break
            hb = None
        self.assertIsNotNone(hb, "no PX4 heartbeat")
        self.m.target_system, self.m.target_component = hb.get_srcSystem(), hb.get_srcComponent()
        self.mav_type = hb.type
        self.stream = None

    def tearDown(self):
        if self.stream:
            if self.stream.poll() is None:
                self.stream.kill()
            self.stream.wait()
            self.stream.stdout.close()
        self.m.close()

    def pump(self, timeout=0.5):
        msg = self.m.recv_match(blocking=True, timeout=timeout)
        while msg is not None:
            t = msg.get_type()
            if t == "HEARTBEAT" and msg.get_srcSystem() == self.m.target_system and msg.autopilot == 12:
                mode = ((msg.custom_mode >> 16) & 0xFF, (msg.custom_mode >> 24) & 0xFF)
                if mode != self.mode:
                    self.modes.append((round(time.time() - self.t0, 1), mode))
                self.mode = mode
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
                  f"alt {self.rel_alt:.1f} m, modes {self.modes[-6:]}, last messages {self.texts[-8:]}")

    def command(self, cmd, *params):
        p = list(params) + [0] * (7 - len(params))
        self.m.mav.command_long_send(self.m.target_system, self.m.target_component, cmd, 0, *p)

    def test_lost_ground_link_returns_along_the_mission(self):
        self.mode, self.armed, self.pos, self.rel_alt, self.track, self.texts = None, False, None, 0.0, [], []
        self.modes, self.mission_seq, self.t0 = [], None, time.time()
        ml = self.mavutil.mavlink
        for msg_id, hz in ((ml.MAVLINK_MSG_ID_GLOBAL_POSITION_INT, 4), (ml.MAVLINK_MSG_ID_MISSION_CURRENT, 2)):
            self.command(ml.MAV_CMD_SET_MESSAGE_INTERVAL, msg_id, 1e6 / hz)
        self.wait(lambda: self.pos is not None and self.mode is not None and abs(self.pos[0]) + abs(self.pos[1]) > 1e-3,
                  120, "a GPS position")
        home = self.pos
        s = SCALE
        alt = 30 if s == 1 else 80
        a, b, c = offset(home, 100 * s, 0), offset(home, 100 * s, 100 * s), offset(home, 200 * s, 100 * s)

        wps = [{"action": "takeoff", "lat": home[0], "lng": home[1], "altitude": alt}]
        wps += [{"action": "flythrough", "lat": p[0], "lng": p[1], "altitude": alt} for p in (a, b, c)]
        up = run_bridge("mavlink_mission.py", ["upload", "--connection", BRIDGE_LINK], {"waypoints": wps})
        self.assertTrue(up.get("success"), up)

        p = subprocess.run(["npx", "tsx", str(ROOT / "tests" / "sitl" / "lost_link_plan.ts")], cwd=str(ROOT),
                           input=json.dumps({"autopilot": "px4", "mavType": self.mav_type,
                                             "options": {"action": "retrace_then_rtl", "gcsTimeoutS": DLL_TIMEOUT_S, "rcLoss": False}}),
                           capture_output=True, text=True, timeout=180)
        out = json.loads(p.stdout.strip().splitlines()[-1])
        self.assertNotIn("error", out, out.get("error"))
        self.assertEqual(out["plan"]["retraceMethod"], "px4-mission-reverse")
        self.assertEqual(out["plan"]["params"]["RTL_TYPE"], 2)
        for name, value in out["plan"]["params"].items():
            r = run_bridge("mavlink_params.py", ["set", "--connection", BRIDGE_LINK, "--name", name, "--value", str(value)])
            self.assertTrue(r.get("success"), (name, r))
            got = run_bridge("mavlink_params.py", ["get", "--connection", BRIDGE_LINK, "--name", name])
            self.assertAlmostEqual(float(got.get("value")), value, msg=(name, got))

        self.stream = subprocess.Popen(
            [sys.executable, str(ROOT / "scripts" / "mavlink_telemetry_stream.py"), "--connection", GCS_LINK, "--rate-hz", "1"],
            cwd=str(ROOT / "scripts"), stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
        first = json.loads(self.stream.stdout.readline())
        self.assertEqual(first.get("type"), "ready", first)
        # Keep reading its output: a full pipe would block the stream and stop its heartbeats.
        threading.Thread(target=lambda: [None for _ in self.stream.stdout], daemon=True).start()
        self.pump(3)

        # AUTO.MISSION, arm.
        self.command(ml.MAV_CMD_DO_SET_MODE, 1, PX4_AUTO, PX4_MISSION)
        self.wait(lambda: self.mode == (PX4_AUTO, PX4_MISSION), 20, "AUTO.MISSION")
        deadline = time.time() + 180 * TIME_SCALE  # the fixed-wing SIH needs a heading reference first
        while not self.armed and time.time() < deadline:
            self.command(ml.MAV_CMD_COMPONENT_ARM_DISARM, 1)
            self.pump(2)
        self.assertTrue(self.armed, f"PX4 refused to arm: {self.texts[-8:]}")
        # Half way along the leg B -> C (by position: MISSION_CURRENT is not always streamed on this link).
        self.wait(lambda: metres_between(self.pos, c) < 55 * s and metres_between(self.pos, b) > 45 * s, 300, "the leg B -> C")

        self.stream.kill()
        cut = time.time()
        cut_pos = self.pos
        self.wait(lambda: self.mode == (PX4_AUTO, PX4_RTL), DLL_TIMEOUT_S + 15, "Return after the ground link was cut")
        rtl_s = time.time() - cut
        self.track = []
        self.wait(lambda: not self.armed, 600, "Return to land and disarm")

        closest_b = min(metres_between(q, b) for q in self.track)
        closest_a = min(metres_between(q, a) for q in self.track)
        landed = metres_between(self.track[-1], home)
        direct_b = distance_to_segment(b, cut_pos, home)
        print(f"\n  PX4 MAV_TYPE {self.mav_type}: Return {rtl_s:.1f} s after the cut; modes {self.modes}; closest pass to B "
              f"{closest_b:.1f} m (straight line home passes {direct_b:.1f} m away), to A {closest_a:.1f} m; "
              f"landed {landed:.1f} m from home")
        tol = 10 if s == 1 else 60
        self.assertLess(rtl_s, (DLL_TIMEOUT_S + 10) * TIME_SCALE)
        self.assertGreater(direct_b, 2 * tol if s == 1 else 200, "test geometry: the straight line must miss B")
        self.assertLess(closest_b, tol, "did not fly back past B")
        self.assertLess(closest_a, tol, "did not fly back past A")
        self.assertLess(landed, 15 if s == 1 else 150)


if __name__ == "__main__":
    unittest.main()
