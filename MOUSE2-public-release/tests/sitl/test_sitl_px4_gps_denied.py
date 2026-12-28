"""GPS-denied navigation on PX4 SITL (SIH quad) with simulated VIO.

Opt-in, flies the SIMULATED vehicle: skipped unless MOUSE_SITL_PX4_GPSDN=1 and
three PX4 MAVLink links are given (never point these at a real aircraft):
  MOUSE_SITL_PX4_CONFIG  probe / parameter writes / telemetry stream (e.g. udpin:0.0.0.0:16702)
  MOUSE_SITL_PX4_VIO     the simulated companion VIO               (e.g. udpin:0.0.0.0:16704)
  MOUSE_SITL_PX4_PILOT   arm / take off / observe / land            (e.g. udpin:0.0.0.0:16706)
Start the VIO and pilot links in PX4's "minimal" mode (`mavlink start ... -m minimal`):
on a busy host, parsing a full "onboard" stream in Python starved the simulated
VIO below EKF2's 200 ms sample gap and EKF2 stopped fusing vision.
and MOUSE_SITL_PX4_PARAM_CMD, a shell prefix that sets a PX4 parameter from
the PX4 shell (used for the simulator's own SIM_GPS_USED only), e.g.
  ".../build/px4_sitl_default/bin/px4-param --instance 7 set"

What is simulated: PX4 v1.18 SIH has no optical flow and no camera. The VIO is
the simulator's ground truth (HIL_STATE_QUATERNION) rotated into a frame whose
x axis points 30 degrees east of north (as a camera's start frame would),
with 2 cm position noise and the true velocity in the same frame, sent as ODOMETRY through scripts/companion/vio_bridge.py's
VisionSender (the real sender, PX4 rules on). GPS loss is SIM_GPS_USED = 0
(the simulated receiver then reports no fix). The EKF2 configuration is the
planner's (shared/gpsDeniedPx4.ts via tests/sitl/gps_denied_plan.ts) written
by `mavlink_gps_denied.py set-params`, i.e. what the configure route does.

Scenario: configure (disarmed) -> EKF2 fuses vision next to GPS -> arm, take
off 10 m, Hold -> GPS lost for 60 s: Hold continues on vision only (drift
measured against ground truth) and the stream monitor reports it without
sending any command -> GPS back -> VIO stopped as well: PX4's position failsafe
takes the vehicle out of Hold -> land.
"""
import json
import math
import os
import random
import subprocess
import sys
import threading
import time
import unittest

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
sys.path.insert(0, os.path.join(ROOT, "scripts"))
sys.path.insert(0, os.path.join(ROOT, "scripts", "companion"))

ENABLED = os.environ.get("MOUSE_SITL_PX4_GPSDN") == "1"
CONFIG = os.environ.get("MOUSE_SITL_PX4_CONFIG", "")
VIO = os.environ.get("MOUSE_SITL_PX4_VIO", "")
PILOT = os.environ.get("MOUSE_SITL_PX4_PILOT", "")
PARAM_CMD = os.environ.get("MOUSE_SITL_PX4_PARAM_CMD", "")
SCALE = float(os.environ.get("MOUSE_SITL_TIME_SCALE", "1") or 1)
R = 6378137.0
HEADING_OFFSET = math.radians(30.0)


def ne(lat0, lon0, lat, lon):
    return math.radians(lat - lat0) * R, math.radians(lon - lon0) * R * math.cos(math.radians(lat0))


def quat_to_euler(q):
    w, x, y, z = q
    roll = math.atan2(2 * (w * x + y * z), 1 - 2 * (x * x + y * y))
    pitch = math.asin(max(-1.0, min(1.0, 2 * (w * y - z * x))))
    yaw = math.atan2(2 * (w * z + x * y), 1 - 2 * (y * y + z * z))
    return roll, pitch, yaw


class SimVio(threading.Thread):
    """Ground truth -> ODOMETRY in a rotated local FRD frame, through VisionSender."""

    def __init__(self, conn):
        super().__init__(daemon=True)
        from pymavlink import mavutil
        import vio_bridge as vb

        self.vb = vb
        self.m = mavutil.mavlink_connection(conn, source_system=8, source_component=197)
        self.m.wait_heartbeat(timeout=60)
        self.m.mav.command_long_send(self.m.target_system, 1, 511, 0, 115, 20000, 0, 0, 0, 0, 0)  # HIL_STATE_QUATERNION 50 Hz
        self.sender = vb.VisionSender(self.m, rate_hz=30)
        assert self.sender.set_autopilot(12) is None
        self.origin = None
        self.running = True
        self.sending = True
        self.sent_at_start = 0
        self.timesync_replies = 0

    def run(self):
        import providers as prov

        last_hb = 0.0
        while self.running:
            if time.time() - last_hb > 1:
                self.m.mav.heartbeat_send(18, 8, 0, 0, 4)
                last_hb = time.time()
            msg = self.m.recv_match(blocking=True, timeout=0.05)
            if msg is None:
                continue
            t = msg.get_type()
            if t == "TIMESYNC":
                r = self.vb.timesync_reply(msg, self.sender.time_usec() * 1000)
                if r is not None:
                    self.m.mav.timesync_send(*r)
                    self.timesync_replies += 1
            elif t == "HIL_STATE_QUATERNION" and self.sending:
                lat, lon, alt = msg.lat / 1e7, msg.lon / 1e7, msg.alt / 1000.0
                if self.origin is None:
                    self.origin = (lat, lon, alt)
                n, e = ne(self.origin[0], self.origin[1], lat, lon)
                d = -(alt - self.origin[2])
                c, s = math.cos(HEADING_OFFSET), math.sin(HEADING_OFFSET)
                x, y = c * n + s * e, -s * n + c * e
                roll, pitch, yaw = quat_to_euler(msg.attitude_quaternion)
                vn, ve, vd = msg.vx / 100.0, msg.vy / 100.0, msg.vz / 100.0
                noise = lambda: random.gauss(0, 0.02)  # noqa: E731
                self.sender.process(prov.Pose(t=time.time(), x=x + noise(), y=y + noise(), z=d + noise(),
                                              roll=roll, pitch=pitch, yaw=yaw - HEADING_OFFSET,
                                              vx=c * vn + s * ve, vy=-s * vn + c * ve, vz=vd,
                                              quality=80, pos_var=0.0025))


class Pilot:
    def __init__(self, conn):
        from pymavlink import mavutil

        self.mu = mavutil
        self.m = mavutil.mavlink_connection(conn, source_system=250)
        self.m.wait_heartbeat(timeout=60)
        for mid, us in ((33, 100000), (115, 100000), (230, 500000), (24, 500000)):
            self.m.mav.command_long_send(self.m.target_system, 1, 511, 0, mid, us, 0, 0, 0, 0, 0)
        self.s = {}
        self.lock = threading.Lock()
        self.texts = []
        self.running = True
        threading.Thread(target=self._loop, daemon=True).start()

    def _loop(self):
        while self.running:
            msg = self.m.recv_match(blocking=True, timeout=0.5)
            if msg is None:
                continue
            t = msg.get_type()
            with self.lock:
                if t == "HEARTBEAT" and msg.get_srcComponent() == 1 and msg.autopilot == 12:
                    self.s["custom_mode"] = msg.custom_mode
                    self.s["armed"] = bool(msg.base_mode & 128)
                elif t == "GLOBAL_POSITION_INT":
                    self.s["est"] = (msg.lat / 1e7, msg.lon / 1e7, msg.relative_alt / 1000.0, msg.alt / 1000.0)
                elif t == "HIL_STATE_QUATERNION":
                    self.s["truth"] = (msg.lat / 1e7, msg.lon / 1e7, msg.alt / 1000.0)
                elif t == "GPS_RAW_INT":
                    self.s["fix"] = msg.fix_type
                elif t == "STATUSTEXT":
                    self.texts.append((time.time(), msg.text))

    def get(self, k):
        with self.lock:
            return self.s.get(k)

    def mode(self):
        cm = self.get("custom_mode") or 0
        return ((cm >> 16) & 0xFF, (cm >> 24) & 0xFF)

    def wait(self, cond, timeout, what):
        end = time.time() + timeout * SCALE
        while time.time() < end:
            if cond():
                return True
            time.sleep(0.2)
        raise AssertionError(f"timed out: {what}; state={self.s}; texts={self.texts[-5:]}")

    def cmd(self, command, *p):
        p = list(p) + [0.0] * (7 - len(p))
        self.m.mav.command_long_send(self.m.target_system, 1, command, 0, *p)

    def takeoff(self, alt):
        est = self.get("est")
        home_amsl = est[3] - est[2]
        end = time.time() + 120 * SCALE
        while not self.get("armed") and time.time() < end:
            self.cmd(400, 1)
            time.sleep(2)
        self.wait(lambda: self.get("armed"), 5, "armed")
        self.cmd(22, 0, 0, 0, float("nan"), float("nan"), float("nan"), home_amsl + alt)
        self.wait(lambda: self.get("est")[2] > alt - 1.0, 120, "takeoff")
        self.wait(lambda: self.mode() == (4, 3), 60, "Hold after takeoff")


def run_json(args, stdin=None):
    out = subprocess.run(args, input=stdin, capture_output=True, text=True, timeout=300 * SCALE)
    line = [x for x in out.stdout.strip().splitlines() if x.startswith("{")][-1]
    return json.loads(line)


def set_sim_param(name, value):
    subprocess.run(PARAM_CMD.split() + [name, str(value)], capture_output=True, timeout=30)


@unittest.skipUnless(ENABLED and CONFIG and VIO and PILOT and PARAM_CMD, "PX4 GPS-denied SITL not configured")
class Px4GpsDeniedSitl(unittest.TestCase):
    results = {}

    @classmethod
    def tearDownClass(cls):
        print("\nPX4 GPS-denied SITL results:", json.dumps(cls.results, indent=1), file=sys.stderr)

    def test_vio_alongside_gps_then_gps_loss(self):
        py = sys.executable
        bridge = os.path.join(ROOT, "scripts", "mavlink_gps_denied.py")
        vio = SimVio(VIO)
        vio.start()
        pilot = Pilot(PILOT)
        stream = None
        try:
            time.sleep(5)
            probe = run_json([py, bridge, "probe", "--connection", CONFIG, "--listen-s", "8"])
            self.assertEqual(probe["autopilot"], "px4")
            # The VIO is on another PX4 link, which PX4 does not forward: the operator states it is fitted.
            os.environ["MOUSE_PLAN_OPTIONS"] = json.dumps({"visionFitted": True})
            plan = run_json(["npx", "tsx", os.path.join(ROOT, "tests", "sitl", "gps_denied_plan.ts")], json.dumps(probe))["plan"]
            self.assertTrue(plan["ok"], plan)
            changes = [{"name": c["name"], "value": c["value"]} for c in plan["changes"]]
            self.results["plan_params"] = {c["name"]: c["value"] for c in plan["params"]}
            self.results["plan_changes"] = changes
            self.results["plan_requires_reboot"] = plan["requiresReboot"]
            # A reboot-only change (EKF2_HGT_REF) is best applied, then PX4 restarted, then this test run:
            # the plan is then already in place and has nothing left to write.
            if changes:
                applied = run_json([py, bridge, "set-params", "--connection", CONFIG, "--params", json.dumps(changes)])
                self.assertTrue(applied["success"], applied)
                self.results["applied"] = applied["applied"]
            set_res = run_json([py, bridge, "set-source", "--connection", CONFIG, "--set", "2"])
            self.assertFalse(set_res["success"])
            self.assertIn("PX4 has no EKF source sets", set_res["error"])

            # EKF2 fuses vision next to GPS
            t0 = time.time()
            fused = None
            while time.time() - t0 < 60 * SCALE:
                p = run_json([py, bridge, "probe", "--connection", CONFIG, "--listen-s", "4"])
                f = (p["messages"].get("fusion") or {}).get("active") or []
                if len(f) > 2 and f[0] and f[2]:
                    fused = f
                    break
            self.assertIsNotNone(fused, "EKF2 never fused vision")
            self.results["fusing_gps_and_vision_after_s"] = round(time.time() - t0, 1)

            # telemetry stream (server path) for the operator view
            stream = subprocess.Popen([py, os.path.join(ROOT, "scripts", "mavlink_telemetry_stream.py"), "--connection",
                                       CONFIG, "--auto-ekf-source", "--no-gcs-heartbeat"],
                                      stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, bufsize=1)
            stream_err = []
            threading.Thread(target=lambda: stream_err.extend(stream.stderr), daemon=True).start()
            rows, events = [], []

            def read():
                for line in stream.stdout:
                    try:
                        o = json.loads(line)
                    except ValueError:
                        continue
                    if not isinstance(o, dict):
                        continue
                    o["_t"] = time.time()
                    (events if o.get("type") == "nav_event" else rows).append(o)
            threading.Thread(target=read, daemon=True).start()

            pilot.takeoff(10.0)
            time.sleep(10)
            truth0 = pilot.get("truth")
            set_sim_param("SIM_GPS_USED", 0)
            pilot.wait(lambda: pilot.get("fix") == 0, 30, "GPS fix lost")
            t_loss = time.time()
            vio_sent_at_loss = vio.sender.sent
            drift, err = [], []
            while time.time() - t_loss < 60 * SCALE:
                tr, est = pilot.get("truth"), pilot.get("est")
                drift.append(math.hypot(*ne(truth0[0], truth0[1], tr[0], tr[1])))
                err.append(math.hypot(*ne(tr[0], tr[1], est[0], est[1])))
                self.assertEqual(pilot.mode(), (4, 3), f"left Hold during GPS loss; texts={pilot.texts[-5:]}")
                time.sleep(0.5)
            nav_rows = [r for r in rows if r.get("_t") > t_loss + 10 * SCALE and "fusedSources" in r]
            self.results["gps_loss"] = {
                "hold_kept_s": round(time.time() - t_loss, 1),
                "vio_rate_hz": round((vio.sender.sent - vio_sent_at_loss) / (time.time() - t_loss), 1),
                "max_drift_from_hold_point_m": round(max(drift), 2),
                "final_drift_m": round(drift[-1], 2),
                "max_estimate_error_m": round(max(err), 2),
                "mean_estimate_error_m": round(sum(err) / len(err), 2),
                "fused_during_loss": nav_rows[-1]["fusedSources"] if nav_rows else None,
                "operator_events": [e["message"] for e in events],
            }
            self.assertLess(max(drift), 5.0, self.results)
            self.assertIsNone(stream.poll(), f"telemetry stream exited: {stream_err[-10:]}")
            self.assertTrue(nav_rows and "gps" not in nav_rows[-1]["fusedSources"] and "ev" in nav_rows[-1]["fusedSources"])
            self.assertTrue(any(e["event"] == "gps_lost" and "vision" in e["message"] for e in events), events)

            # GPS back, then VIO lost too: PX4's own failsafe, nothing from us
            set_sim_param("SIM_GPS_USED", 10)
            pilot.wait(lambda: pilot.get("fix") == 3, 30, "GPS back")
            time.sleep(15)
            set_sim_param("SIM_GPS_USED", 0)
            pilot.wait(lambda: pilot.get("fix") == 0, 30, "GPS lost again")
            vio.sending = False
            t_both = time.time()
            pilot.wait(lambda: pilot.mode() != (4, 3), 90, "failsafe out of Hold with no position source")
            self.results["no_position_source"] = {"left_hold_after_s": round(time.time() - t_both, 1),
                                                  "mode_main_sub": pilot.mode(),
                                                  "texts": [x[1] for x in pilot.texts[-6:]]}
        finally:
            set_sim_param("SIM_GPS_USED", 10)
            vio.sending = True
            try:
                pilot.cmd(21)  # land
                pilot.wait(lambda: not pilot.get("armed"), 120, "landed and disarmed")
            except AssertionError:
                pass
            if stream:
                stream.terminate()
                try:
                    stream.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    stream.kill()
            vio.running = False
            pilot.running = False
            self.results["vio_sent"] = vio.sender.sent
            self.results["timesync_replies"] = vio.timesync_replies


if __name__ == "__main__":
    unittest.main()
