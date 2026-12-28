"""SITL: AI follow video loss -> hover, RTL after the timeout (owner decision 2026-12-08).

Starts its own ArduCopter SITL (quad "x", fresh EEPROM in a temp dir, real
time) and runs the follow program in ground mode with the synthetic camera
and a simulated walking person (tests/sitl/test_sitl_follow.py's Monitor and
FollowProc). `--sim-video-stall-after` makes the synthetic camera stop
delivering frames, and a short `--video-lost-rtl-s` stands in for the 300 s
default:

  1. video lost while following: the vehicle hovers in GUIDED (drift and
     height change measured), the status counts down, and RTL is commanded at
     the timeout (the vehicle's mode becomes RTL);
  2. video lost, then the pilot changes mode (BRAKE) before the timeout: the
     program stops (pilot_override) and never commands RTL.

    MOUSE_SITL_BINARY=.../arducopter MOUSE_SITL_ARDUPILOT=.../ardupilot \\
    MOUSE_SITL_FLY=1 MOUSE_SITL_INSTANCE=41 python -m unittest tests.sitl.test_sitl_follow_video_loss -v

Ports: follow program on 5760+10*I, this test's monitor ("pilot") on 5762+10*I.
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest

BINARY = os.environ.get("MOUSE_SITL_BINARY", "").strip()
APDIR = os.environ.get("MOUSE_SITL_ARDUPILOT", "").strip()
FLY = os.environ.get("MOUSE_SITL_FLY", "").strip() == "1"
INSTANCE = int(os.environ.get("MOUSE_SITL_INSTANCE", "41"))
PORT0 = 5760 + 10 * INSTANCE
RTL_AFTER_S = float(os.environ.get("MOUSE_SITL_VIDEO_RTL_S", "20"))
STALL_AFTER_S = 45.0

# test_sitl_follow reads its links from the environment at import time.
os.environ["MOUSE_SITL_FOLLOW_CONNECTION"] = f"tcp:127.0.0.1:{PORT0}"
os.environ["MOUSE_SITL_MONITOR"] = f"tcp:127.0.0.1:{PORT0 + 2}"
sys.path.insert(0, os.path.dirname(__file__))
from test_sitl_follow import HEIGHT, FollowProc, Monitor, dist  # noqa: E402


class Sitl:
    def __init__(self):
        self.dir = tempfile.mkdtemp(prefix="mouse-sitl-video-")
        parm = os.path.join(self.dir, "defaults.parm")
        with open(parm, "w") as out:
            for f in ("copter.parm",):
                with open(os.path.join(APDIR, "Tools", "autotest", "default_params", f)) as src:
                    out.write(src.read() + "\n")
        self.log = open(os.path.join(self.dir, "sitl.log"), "w")
        self.proc = subprocess.Popen([BINARY, "--model", "x", "--speedup", "1", f"-I{INSTANCE}", "--defaults", parm],
                                     cwd=self.dir, stdout=self.log, stderr=subprocess.STDOUT)

    def open_serial1(self):
        """SITL opens SERIAL1 only after a client has connected to SERIAL0."""
        from pymavlink import mavutil
        deadline = time.time() + 300
        while time.time() < deadline:
            try:
                first = mavutil.mavlink_connection(f"tcp:127.0.0.1:{PORT0}", autoreconnect=False)
                hb = first.wait_heartbeat(timeout=60)
                first.close()
                if hb is not None:
                    time.sleep(1)
                    return
            except OSError:
                pass
            time.sleep(2)
        raise AssertionError("SITL never answered on SERIAL0")

    def close(self):
        if self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                self.proc.kill()
        self.log.close()
        shutil.rmtree(self.dir, ignore_errors=True)


@unittest.skipUnless(BINARY and APDIR and FLY, "set MOUSE_SITL_BINARY, MOUSE_SITL_ARDUPILOT and MOUSE_SITL_FLY=1")
class FollowVideoLossSitl(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.sitl = Sitl()
        cls.sitl.open_serial1()
        cls.mon = Monitor(os.environ["MOUSE_SITL_MONITOR"])
        cls.results = {}

    @classmethod
    def tearDownClass(cls):
        print("\nSITL follow video-loss results:", json.dumps(cls.results, indent=1), file=sys.stderr)
        cls.mon.close()
        cls.sitl.close()

    def start(self):
        self.mon.takeoff(HEIGHT)
        return FollowProc({"start_n": 25, "start_e": 0, "heading_deg": 90, "speed_mps": 1.0, "start_after_s": 5},
                          "--sim-video-stall-after", str(STALL_AFTER_S), "--video-lost-rtl-s", str(RTL_AFTER_S))

    @staticmethod
    def wait_video_lost(f, timeout):
        """The first status with reason video_lost. The track ages out
        (occlusion_s) a moment before the video does (video_timeout_s), so a
        short "target_lost (occluded)" comes first and is then upgraded."""
        end = time.time() + timeout
        while time.time() < end:
            with f.lock:
                hit = [x for x in f.status if x.get("state") == "target_lost" and x.get("reason") == "video_lost"]
            if hit:
                return hit[0]
            time.sleep(0.2)
        raise AssertionError(f"no video_lost status: last={f.last()}")

    def test_1_video_lost_hovers_then_rtl_after_timeout(self):
        f = self.start()
        try:
            f.wait_state(("following",), 60)
            lost = self.wait_video_lost(f, STALL_AFTER_S + 30)
            t_lost = lost["_t"]
            lat0, lon0, alt0 = self.mon.get("lat"), self.mon.get("lon"), self.mon.get("alt")
            drift = dh = 0.0
            countdown = []
            while time.time() < t_lost + RTL_AFTER_S - 1.5:
                s = f.last()
                if s.get("videoLost"):
                    countdown.append(s["videoLost"]["rtlInS"])
                drift = max(drift, dist(lat0, lon0, self.mon.get("lat"), self.mon.get("lon")))
                dh = max(dh, abs(self.mon.get("alt") - alt0))
                self.assertEqual(self.mon.get("mode"), "GUIDED", "hovering in GUIDED before the timeout")
                time.sleep(0.5)
            ret = f.wait_state(("returning",), 15)
            self.assertEqual(ret.get("reason"), "video_lost_rtl", ret)
            self.mon.wait(lambda: self.mon.get("mode") == "RTL", 10, "vehicle in RTL")
            res = {"rtlAfterS": RTL_AFTER_S, "lostToReturningS": round(ret["_t"] - t_lost, 2),
                   "hoverMaxDriftM": round(drift, 2), "hoverMaxHeightChangeM": round(dh, 2),
                   "countdownFirst": countdown[0] if countdown else None, "countdownLast": countdown[-1] if countdown else None}
            self.results["video_lost_rtl"] = res
            self.assertGreaterEqual(res["lostToReturningS"], RTL_AFTER_S - 1.0, res)
            self.assertLessEqual(res["lostToReturningS"], RTL_AFTER_S + 3.0, res)
            self.assertTrue(countdown and countdown[0] > countdown[-1], res)
            self.assertLess(drift, 3.0, res)
            f.p.wait(20)
            # let RTL bring it home and land before the next scenario
            self.mon.wait(lambda: not self.mon.get("armed"), 240, "RTL landed and disarmed")
        finally:
            f.close()

    def test_2_pilot_mode_change_cancels_the_rtl(self):
        f = self.start()
        try:
            f.wait_state(("following",), 60)
            lost = self.wait_video_lost(f, STALL_AFTER_S + 30)
            time.sleep(RTL_AFTER_S / 2)
            self.mon.set_mode("BRAKE")
            st = f.wait_state(("stopped",), 15)
            self.assertEqual(st.get("reason"), "pilot_override", st)
            time.sleep(RTL_AFTER_S)
            self.assertNotIn("returning", f.states())
            self.assertEqual(self.mon.get("mode"), "BRAKE", "nothing took control back from the pilot")
            self.results["pilot_cancels"] = {"stoppedReason": st.get("reason"), "modeAfterTimeout": self.mon.get("mode")}
        finally:
            f.close()
