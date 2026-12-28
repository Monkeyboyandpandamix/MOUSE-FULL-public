"""Lost-link behaviour on PX4 v1.18 SITL (SIH quad) with the app's lost-link plan (LOST-LINK-b, PX4 part).

Report-only: this records what PX4 does; it changes no failsafe logic. Opt-in,
flies the SIMULATED vehicle: MOUSE_SITL_PX4_LOSTLINK=1, MOUSE_SITL_PX4_LINK
(commands/observation, e.g. udpin:0.0.0.0:16752) and MOUSE_SITL_PX4_HEARTBEAT
(the ground station's link, e.g. udpin:0.0.0.0:16754). Never point it at a real
aircraft.

1. The plan comes from the server's own planner (server/services/lostLink.ts,
   planLostLink for "px4"/"copter" with the route's default options:
   retrace_then_rtl, 5 s, RC loss too), run through node; it is written with
   scripts/mavlink_params.py (the bridge POST /api/mavlink/failsafe/lost-link
   uses through the vehicle adapter) and read back.
2. scripts/mavlink_telemetry_stream.py runs on the heartbeat link as the
   ground station (MAV_TYPE_GCS heartbeats, as the server's stream does).
3. Arm, take off, fly an L (50 m north, then 50 m east) with DO_REPOSITION,
   then Hold. The command link uses system id 250 and sends no HEARTBEAT.
4. Kill the stream (link lost) and record: time to PX4's reaction and the mode
   it chose, the path home (closest pass to the corner of the L against the
   straight line), where it lands, and whether it disarms.

Asserted: the plan reads back from the vehicle, PX4 leaves Hold for Return
within COM_DL_LOSS_T + margin, lands within 10 m of home and disarms. The path
is recorded, not asserted (PX4 has no flown-path retrace: the plan's notes say
it uses Return mode).
"""
import json
import math
import os
import pathlib
import subprocess
import sys
import time
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
ENABLED = os.environ.get("MOUSE_SITL_PX4_LOSTLINK") == "1"
LINK = os.environ.get("MOUSE_SITL_PX4_LINK", "").strip()
HB_LINK = os.environ.get("MOUSE_SITL_PX4_HEARTBEAT", "").strip()
WALL = float(os.environ.get("MOUSE_SITL_WALL_SCALE", "1"))

AUTO = 4
SUB_LOITER, SUB_RTL, SUB_LAND, SUB_TAKEOFF = 3, 5, 6, 2
MODE_NAMES = {(4, 1): "AUTO.READY", (4, 2): "AUTO.TAKEOFF", (4, 3): "AUTO.LOITER (Hold)", (4, 4): "AUTO.MISSION",
              (4, 5): "AUTO.RTL (Return)", (4, 6): "AUTO.LAND", (4, 7): "AUTO.RTGS", (3, 0): "POSCTL", (2, 0): "ALTCTL",
              (1, 0): "MANUAL", (6, 0): "OFFBOARD", (5, 0): "ACRO", (8, 0): "STABILIZED"}


def metres_between(a, b):
    lat = math.radians((a[0] + b[0]) / 2)
    return math.hypot((a[0] - b[0]) * 111_320, (a[1] - b[1]) * 111_320 * math.cos(lat))


def offset(origin, north_m, east_m):
    return (origin[0] + north_m / 111_320, origin[1] + east_m / (111_320 * math.cos(math.radians(origin[0]))))


def point_to_segment_m(p, a, b):
    """Distance (m) from p to segment a-b, in a local flat frame around a."""
    k = 111_320
    c = math.cos(math.radians(a[0]))
    px, py = (p[1] - a[1]) * k * c, (p[0] - a[0]) * k
    bx, by = (b[1] - a[1]) * k * c, (b[0] - a[0]) * k
    t = max(0.0, min(1.0, (px * bx + py * by) / max(1e-9, bx * bx + by * by)))
    return math.hypot(px - t * bx, py - t * by)


def app_plan():
    """The server's own plan for a PX4 copter with the route's default options."""
    code = (
        "import { planLostLink, parseLostLinkOptions } from './server/services/lostLink.ts';"
        "const o = parseLostLinkOptions({});"
        "if (!o.ok) throw new Error(o.error);"
        "console.log(JSON.stringify(planLostLink('px4', 'copter', o.options)));"
    )
    out = subprocess.run(["node", "--import", "tsx", "--input-type=module", "-e", code], cwd=str(ROOT),
                         capture_output=True, text=True, timeout=120 * WALL)
    res = json.loads(out.stdout.strip().splitlines()[-1])
    assert res.get("ok"), res
    return res["plan"]


def bridge(args):
    out = subprocess.run([sys.executable, str(ROOT / "scripts" / "mavlink_params.py"), *args],
                         capture_output=True, text=True, timeout=60 * WALL)
    return json.loads(out.stdout.strip().splitlines()[-1])


@unittest.skipUnless(ENABLED and LINK and HB_LINK, "needs MOUSE_SITL_PX4_LOSTLINK=1, MOUSE_SITL_PX4_LINK, MOUSE_SITL_PX4_HEARTBEAT")
class Px4LostLink(unittest.TestCase):
    def setUp(self):
        self.stream = None
        self.m = None
        self.result = {}

    def tearDown(self):
        print("\nPX4 lost-link result:", json.dumps(self.result, indent=1))
        if self.stream and self.stream.poll() is None:
            self.stream.kill()
            self.stream.wait()
        if self.m is not None:
            try:
                if self.armed:
                    self.command(21)  # NAV_LAND: never leave the simulated vehicle flying
                    self.wait(lambda: not self.armed, 120, "landing after the test")
            except Exception:
                pass
            self.m.close()

    # -- link helpers ----------------------------------------------------------------
    def connect(self):
        from pymavlink import mavutil
        self.mavutil = mavutil
        self.m = mavutil.mavlink_connection(LINK, source_system=250, autoreconnect=False)
        hb = self.m.wait_heartbeat(timeout=30 * WALL)
        self.assertIsNotNone(hb)
        self.ts = self.m.target_system
        for mid, us in ((33, 200000), (242, 1000000)):  # GLOBAL_POSITION_INT 5 Hz, HOME_POSITION 1 Hz
            self.m.mav.command_long_send(self.ts, 1, 511, 0, mid, us, 0, 0, 0, 0, 0)
        self.mode, self.armed, self.pos, self.rel_alt, self.home = None, False, None, 0.0, None
        self.track, self.texts, self.mode_log = [], [], []

    def pump(self, timeout=0.5):
        msg = self.m.recv_match(blocking=True, timeout=timeout)
        while msg is not None:
            t = msg.get_type()
            if t == "HEARTBEAT" and msg.get_srcSystem() == self.ts and msg.get_srcComponent() == 1 and msg.autopilot == 12:
                cm = msg.custom_mode
                mode = ((cm >> 16) & 0xFF, (cm >> 24) & 0xFF)
                if mode != self.mode:
                    self.mode_log.append((round(time.time(), 2), MODE_NAMES.get(mode, str(mode))))
                self.mode = mode
                self.armed = bool(msg.base_mode & 128)
            elif t == "GLOBAL_POSITION_INT" and msg.get_srcSystem() == self.ts:
                self.pos = (msg.lat / 1e7, msg.lon / 1e7)
                self.rel_alt = msg.relative_alt / 1000.0
                self.track.append((time.time(), self.pos, self.rel_alt))
            elif t == "HOME_POSITION":
                self.home = (msg.latitude / 1e7, msg.longitude / 1e7)
            elif t == "STATUSTEXT":
                self.texts.append(msg.text)
            msg = self.m.recv_match(blocking=False)

    def wait(self, cond, seconds, what):
        deadline = time.time() + seconds * WALL
        while time.time() < deadline:
            self.pump()
            if cond():
                return
        self.fail(f"timed out waiting for {what}: mode {self.mode}, armed {self.armed}, pos {self.pos}, "
                  f"alt {self.rel_alt:.1f} m, texts {self.texts[-8:]}")

    def command(self, cmd, *p):
        p = list(p) + [0] * (7 - len(p))
        self.m.mav.command_long_send(self.ts, 1, cmd, 0, *p)

    def set_mode(self, main, sub):
        self.command(176, 1 | 128 if self.armed else 1, main, sub)  # DO_SET_MODE, custom mode
        self.wait(lambda: self.mode == (main, sub), 20, f"mode {main}/{sub}")

    def reposition(self, target, amsl):
        # MAV_CMD_DO_REPOSITION (192): PX4 flies there in Hold.
        self.m.mav.command_int_send(self.ts, 1, 0, 192, 0, 0, -1, 1, 0, float("nan"),
                                    int(target[0] * 1e7), int(target[1] * 1e7), amsl)
        self.wait(lambda: self.pos and metres_between(self.pos, target) < 3, 120, f"arrival at {target}")

    # -- test --------------------------------------------------------------------------
    def test_link_loss_with_the_app_plan(self):
        plan = app_plan()
        self.result["plan"] = {"params": plan["params"], "retraceSupported": plan["retraceSupported"], "notes": plan["notes"]}

        before = {n: bridge(["get", "--connection", LINK, "--name", n, "--timeout", str(8 * WALL)]).get("value") for n in plan["params"]}
        self.result["before"] = before
        for name, value in plan["params"].items():
            w = bridge(["set", "--connection", LINK, "--name", name, "--value", str(value), "--timeout", str(8 * WALL)])
            self.assertTrue(w.get("success") and abs(float(w["value"]) - value) < 1e-6, f"{name}: {w}")
        after = {n: bridge(["get", "--connection", LINK, "--name", n, "--timeout", str(8 * WALL)]).get("value") for n in plan["params"]}
        self.result["readBack"] = after
        self.assertEqual({k: float(v) for k, v in after.items()}, {k: float(v) for k, v in plan["params"].items()})
        timeout_s = float(plan["params"]["COM_DL_LOSS_T"])

        self.connect()
        self.stream = subprocess.Popen(
            [sys.executable, str(ROOT / "scripts" / "mavlink_telemetry_stream.py"), "--connection", HB_LINK, "--rate-hz", "1"],
            cwd=str(ROOT / "scripts"), stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
        first = json.loads(self.stream.stdout.readline())
        self.assertEqual(first.get("type"), "ready", first)
        self.wait(lambda: self.pos is not None and self.home is not None and self.mode is not None, 120, "position and home")
        home = self.home
        amsl = None

        def arm():
            if not self.armed:
                self.command(400, 1)
                self.pump(1)
            return self.armed
        self.wait(arm, 120, "arm")
        self.command(22, 0, 0, 0, float("nan"), float("nan"), float("nan"), float("nan"))  # NAV_TAKEOFF, PX4 default height
        self.wait(lambda: self.mode == (AUTO, SUB_LOITER) and self.rel_alt > 2.0, 90, "takeoff then Hold")
        # Climb to 15 m above home on the spot, then the L.
        msg = self.m.recv_match(type="GLOBAL_POSITION_INT", blocking=True, timeout=5)
        amsl = msg.alt / 1000.0 - msg.relative_alt / 1000.0 + 15
        self.reposition(self.pos, amsl)
        self.wait(lambda: self.rel_alt > 13.5, 60, "15 m")
        corner = offset(home, 50, 0)
        far = offset(home, 50, 50)
        self.reposition(corner, amsl)
        self.reposition(far, amsl)
        self.pump(3)
        self.assertEqual(self.mode, (AUTO, SUB_LOITER), "holding at the far corner")

        # Cut the ground link.
        self.stream.kill()
        self.stream.wait()
        cut = time.time()
        self.wait(lambda: self.mode != (AUTO, SUB_LOITER), timeout_s + 20, "PX4 to react to the lost link")
        reaction_s = time.time() - cut
        first_mode = MODE_NAMES.get(self.mode, str(self.mode))
        self.track = []
        self.wait(lambda: not self.armed, 300, "landing and disarm")
        landed = self.track[-1][1] if self.track else self.pos
        closest_corner = min(metres_between(p, corner) for _, p, _ in self.track)
        max_off_line = max(point_to_segment_m(p, far, home) for _, p, _ in self.track)
        max_alt = max(a for _, _, a in self.track)
        self.result.update({
            "reactionS": round(reaction_s, 1),
            "COM_DL_LOSS_T": timeout_s,
            "firstMode": first_mode,
            "modes": [m for _, m in self.mode_log],
            "closestPassToCornerM": round(closest_corner, 1),
            "straightLineCornerClearanceM": round(50 * math.sqrt(2) / 2, 1),
            "maxDistanceFromStraightLineM": round(max_off_line, 1),
            "maxAltDuringReturnM": round(max_alt, 1),
            "landedFromHomeM": round(metres_between(landed, home), 1),
            "disarmed": not self.armed,
            "statustext": self.texts[-12:],
        })
        self.assertLess(reaction_s, (timeout_s + 15) * WALL)
        self.assertEqual(first_mode, "AUTO.RTL (Return)")
        self.assertLess(metres_between(landed, home), 10)


if __name__ == "__main__":
    unittest.main()
