"""Lost-link return against ArduCopter SITL (opt-in: MOUSE_SITL_CONNECTION + MOUSE_SITL_FLY=1).

Configures the failsafe the way POST /api/mavlink/failsafe/lost-link does for a
copter (server/services/lostLink.ts: FS_GCS_ENABLE=3 SmartRTL-or-RTL, FS_OPTIONS
bit 4 cleared, SRTL_POINTS), runs the real telemetry stream
(scripts/mavlink_telemetry_stream.py) as the ground station's heartbeat on a
second link, flies an L-shaped path, switches to LOITER (a pilot mode, where
ArduCopter's default FS_OPTIONS would ignore a GCS loss), then stops the stream.

Expected: within FS_GCS_TIMEOUT + margin the vehicle enters SMART_RTL, flies back
past the corner of the L (retracing, not the straight line home) and lands at
home.

The commanding link uses MAVLink system id 250 and never sends HEARTBEAT, RC
override or MANUAL_CONTROL, which ArduPilot would count as a ground station.

Links (SITL instance N listens on 5760+10N, 5762+10N, 5763+10N):
  MOUSE_SITL_CONNECTION  commands             (default tcp:127.0.0.1:5760)
  MOUSE_SITL_HEARTBEAT   telemetry stream/GCS (default tcp:127.0.0.1:5763)
"""
import json
import math
import os
import pathlib
import subprocess
import sys
import threading
import time
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
CONN = os.environ.get("MOUSE_SITL_CONNECTION")
FLY = os.environ.get("MOUSE_SITL_FLY") == "1"
HB_LINK = os.environ.get("MOUSE_SITL_HEARTBEAT", "tcp:127.0.0.1:5763")
TIME_SCALE = float(os.environ.get("MOUSE_SITL_TIME_SCALE", "1"))

COPTER_GUIDED, COPTER_LOITER, COPTER_LAND, COPTER_SMART_RTL = 4, 5, 9, 21
GCS_TIMEOUT_S = 5


def metres_between(a, b):
    lat = math.radians((a[0] + b[0]) / 2)
    return math.hypot((a[0] - b[0]) * 111_320, (a[1] - b[1]) * 111_320 * math.cos(lat))


def offset(origin, north_m, east_m):
    lat = origin[0] + north_m / 111_320
    lng = origin[1] + east_m / (111_320 * math.cos(math.radians(origin[0])))
    return (lat, lng)


@unittest.skipUnless(CONN and FLY, "needs MOUSE_SITL_CONNECTION and MOUSE_SITL_FLY=1 (simulated flight)")
class LostLinkReturnTest(unittest.TestCase):
    def setUp(self):
        from pymavlink import mavutil
        self.mavutil = mavutil
        self.m = mavutil.mavlink_connection(CONN, source_system=250, autoreconnect=False)
        hb = self.m.wait_heartbeat(timeout=30 * TIME_SCALE)
        self.assertIsNotNone(hb, "no heartbeat from SITL")
        self.stream = None

    def tearDown(self):
        if self.stream:
            if self.stream.poll() is None:
                self.stream.kill()
            self.stream.wait()
            self.stream.stdout.close()
        try:
            self.set_mode(COPTER_LAND)
        except Exception:
            pass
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
        self.m.mav.param_request_read_send(self.m.target_system, self.m.target_component, name.encode(), -1)
        deadline = time.time() + 10 * TIME_SCALE
        while time.time() < deadline:
            msg = self.m.recv_match(type="PARAM_VALUE", blocking=True, timeout=2)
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
                self.mode = msg.custom_mode
                self.armed = bool(msg.base_mode & 128)
            elif t == "GLOBAL_POSITION_INT":
                self.pos = (msg.lat / 1e7, msg.lon / 1e7)
                self.rel_alt = msg.relative_alt / 1000.0
                self.track.append(self.pos)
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

    def goto(self, target, alt):
        self.m.mav.set_position_target_global_int_send(
            0, self.m.target_system, self.m.target_component,
            self.mavutil.mavlink.MAV_FRAME_GLOBAL_RELATIVE_ALT_INT, 0b0000111111111000,
            int(target[0] * 1e7), int(target[1] * 1e7), alt, 0, 0, 0, 0, 0, 0, 0, 0)
        self.wait(lambda: metres_between(self.pos, target) < 3, 90, f"arrival at {target}")

    # -- test ------------------------------------------------------------------------
    def test_lost_ground_link_retraces_path_home(self):
        self.mode, self.armed, self.pos, self.rel_alt, self.track, self.texts = None, False, None, 0.0, [], []
        self.m.mav.request_data_stream_send(self.m.target_system, self.m.target_component,
                                            self.mavutil.mavlink.MAV_DATA_STREAM_ALL, 4, 1)
        # GLOBAL_POSITION_INT reads 0,0 until the EKF has a GPS origin.
        self.wait(lambda: self.pos is not None and self.mode is not None and abs(self.pos[0]) + abs(self.pos[1]) > 1e-3,
                  120, "a GPS position")

        # What the lost-link route writes for a copter with no RC pilot.
        self.set_param("FS_GCS_ENABLE", 3)
        self.set_param("FS_GCS_TIMEOUT", GCS_TIMEOUT_S)
        self.set_param("SRTL_POINTS", 300)
        self.set_param("FS_OPTIONS", int(self.get_param("FS_OPTIONS")) & ~16)

        # Ground-station heartbeat: the real telemetry stream on its own link.
        self.stream = subprocess.Popen(
            [sys.executable, str(ROOT / "scripts" / "mavlink_telemetry_stream.py"), "--connection", HB_LINK, "--rate-hz", "1"],
            cwd=str(ROOT / "scripts"), stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
        first = json.loads(self.stream.stdout.readline())
        self.assertEqual(first.get("type"), "ready", first)
        # Keep reading its rows: an undrained pipe fills, the stream blocks on write and stops
        # sending heartbeats, and the failsafe fires mid-flight. Since the stream also emits
        # motor rows (FRAME-HW) that happened ~1 min in, before the link was cut (audit pass 6).
        threading.Thread(target=lambda out: [None for _ in out], args=(self.stream.stdout,), daemon=True).start()

        self.set_mode(COPTER_GUIDED)
        self.wait(lambda: self._arm(), 120, "arm")
        home = self.pos
        self.m.mav.command_long_send(self.m.target_system, self.m.target_component,
                                     self.mavutil.mavlink.MAV_CMD_NAV_TAKEOFF, 0, 0, 0, 0, 0, 0, 0, 15)
        self.wait(lambda: self.rel_alt > 13, 60, "climb to 15 m")

        corner = offset(home, 50, 0)
        far = offset(home, 50, 50)
        self.goto(corner, 15)
        self.goto(far, 15)
        self.set_mode(COPTER_LOITER)  # a pilot mode: default FS_OPTIONS would ignore the loss here
        self.pump(2)

        # Cut the ground link.
        self.stream.kill()
        cut = time.time()
        self.wait(lambda: self.mode == COPTER_SMART_RTL, GCS_TIMEOUT_S + 15, "SMART_RTL after the ground link was cut")
        reaction_s = time.time() - cut
        self.track = []
        self.wait(lambda: not self.armed, 240, "SmartRTL to land and disarm")

        closest_to_corner = min(metres_between(p, corner) for p in self.track)
        direct_line_clearance = 50 * math.sqrt(2) / 2  # distance from the corner to the straight line far->home
        landed_from_home = metres_between(self.track[-1], home)
        print(f"\n  SMART_RTL after {reaction_s:.1f} s; closest pass to the corner {closest_to_corner:.1f} m "
              f"(a straight line home passes {direct_line_clearance:.1f} m away); landed {landed_from_home:.1f} m from home")
        self.assertLess(reaction_s, (GCS_TIMEOUT_S + 10) * TIME_SCALE)
        self.assertLess(closest_to_corner, 10, "the vehicle did not retrace its path past the corner")
        self.assertLess(landed_from_home, 10)

    def _arm(self):
        if not self.armed:
            self.m.mav.command_long_send(self.m.target_system, self.m.target_component,
                                         self.mavutil.mavlink.MAV_CMD_COMPONENT_ARM_DISARM, 0, 1, 0, 0, 0, 0, 0, 0)
            self.pump(1)
        return self.armed


if __name__ == "__main__":
    unittest.main()
