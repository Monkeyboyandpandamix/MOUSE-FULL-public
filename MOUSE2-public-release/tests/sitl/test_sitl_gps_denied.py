"""GPS-denied navigation against ArduCopter SITL (opt-in; flies the SIMULATED vehicle).

Needs MOUSE_SITL_CONNECTION, MOUSE_SITL_FLY=1 and MOUSE_SITL_GPS_DENIED=1, node
+ node_modules (the EKF source plan comes from shared/gpsDenied.ts via
tests/sitl/gps_denied_plan.ts) and a SITL started with a simulated motion-capture
ExtNav on SERIAL5:

  arducopter --model + -I0 --defaults Tools/autotest/default_params/copter.parm --serial5=sim:vicon:

The test "fits" the simulated sensors itself (SIM_FLOW_ENABLE, FLOW_TYPE=10,
RNGFND1_TYPE=100 down-facing; for the ExtNav case SERIAL5_PROTOCOL=2 and VISO_TYPE=2:
ArduPilot routes the motion-capture messages to the GCS, so with SERIAL5 on the
probe would see VIO traffic and plan for it) and reboots
SITL. Everything else goes through the app's own code: the capability probe
(scripts/mavlink_gps_denied.py), the plan (shared/gpsDenied.ts), parameter
writes (scripts/mavlink_params.py, as the configure route does), MAVFTP install
of the on-board switcher, and the server telemetry stream's monitor.

Scenarios, each: GUIDED takeoff to 10 m, LOITER with centred sticks, GPS off
(SIM_GPS1_ENABLE=0) for HOLD_S, GPS back on, LAND. The hold is measured on the
simulator's TRUE position (SIMSTATE), not the EKF's estimate.
  A  optical flow + rangefinder, on-board Lua switcher
  B  optical flow + rangefinder, switcher disabled, server stream monitor switches
  C  ExtNav (vicon) + optical flow, on-board Lua switcher
"""
import json
import math
import os
import subprocess
import sys
import threading
import time
import unittest

sys.path.insert(0, os.path.dirname(__file__))
from test_sitl_bridges import CONN, FLY, MONITOR, ROOT, SCRIPTS  # noqa: E402
from test_sitl_stabilization import CentredSticks  # noqa: E402

ENABLED = os.environ.get("MOUSE_SITL_GPS_DENIED", "").strip() == "1"
STREAM_CONN = os.environ.get("MOUSE_SITL_STREAM_CONNECTION", "tcp:127.0.0.1:5763")
HOLD_S = float(os.environ.get("MOUSE_SITL_GPS_DENIED_HOLD_S", "60"))
FLOW_BOUND_M = float(os.environ.get("MOUSE_SITL_FLOW_BOUND_M", "10"))
EXTNAV_BOUND_M = float(os.environ.get("MOUSE_SITL_EXTNAV_BOUND_M", "5"))
LUA = os.path.join(SCRIPTS, "ardupilot", "mouse_gps_denied.lua")
RESULTS = {}


def log(*a):
    print("[gps-denied]", *a, flush=True)


def dist_m(a, b):
    dn = (b[0] - a[0]) * 111_320.0
    de = (b[1] - a[1]) * 111_320.0 * math.cos(math.radians(a[0]))
    return math.hypot(dn, de)


def bridge(script, args, timeout=120):
    p = subprocess.run([sys.executable, os.path.join(SCRIPTS, script), *args], capture_output=True, text=True, timeout=timeout)
    lines = [l for l in p.stdout.splitlines() if l.strip().startswith("{")]
    if not lines:
        raise AssertionError(f"{script} {args}: no JSON\n{p.stdout}\n{p.stderr[-2000:]}")
    return json.loads(lines[-1])


def plan_for(probe):
    p = subprocess.run(["npx", "tsx", os.path.join(ROOT, "tests", "sitl", "gps_denied_plan.ts")], input=json.dumps(probe),
                       capture_output=True, text=True, timeout=300, cwd=ROOT)
    if p.returncode != 0:
        raise AssertionError(p.stderr[-2000:])
    return json.loads(p.stdout.strip().splitlines()[-1])


class Observer:
    """Watches the vehicle on the monitor link in a thread (true position, mode, switcher reports)."""

    def __init__(self, conn):
        from pymavlink import mavutil
        self.mavutil = mavutil
        self.conn = conn
        self.lock = threading.Lock()
        self.stop = threading.Event()
        self.reset_state()
        self.open()

    def reset_state(self):
        self.true_pos = None
        self.pos = None
        self.rel_alt = None
        self.mode = None
        self.armed = None
        self.gdn_src = None
        self.texts = []
        self.acks = []
        self.params = {}
        self.ekf_flags = None

    def open(self):
        for _ in range(30):
            try:
                self.mav = self.mavutil.mavlink_connection(self.conn, autoreconnect=False)
                if self.mav.wait_heartbeat(timeout=10) is not None:
                    break
            except OSError:
                pass
            # SITL opens the other ports only after a client has connected to SERIAL0.
            try:
                first = self.mavutil.mavlink_connection(CONN, autoreconnect=False)
                first.wait_heartbeat(timeout=10)
                first.close()
            except OSError:
                pass
            time.sleep(2)
        else:
            raise AssertionError("no heartbeat on the monitor link")
        for msg_id, us in ((33, 100_000), (164, 100_000), (0, 200_000), (193, 200_000)):  # GPI, SIMSTATE, HB, EKF
            self.mav.mav.command_long_send(self.mav.target_system, self.mav.target_component,
                                           self.mavutil.mavlink.MAV_CMD_SET_MESSAGE_INTERVAL, 0, msg_id, us, 0, 0, 0, 0, 0)
        self.stop.clear()
        self.thread = threading.Thread(target=self.run, daemon=True)
        self.thread.start()

    def close(self):
        self.stop.set()
        self.thread.join(timeout=2)
        self.mav.close()

    def run(self):
        mav = self.mavutil.mavlink
        while not self.stop.is_set():
            try:
                m = self.mav.recv_match(blocking=True, timeout=0.2)
            except Exception:  # noqa: BLE001 - link drops during reboot
                time.sleep(0.2)
                continue
            if m is None:
                time.sleep(0.02)  # a closed socket returns at once
                continue
            t = m.get_type()
            with self.lock:
                if t == "SIMSTATE":
                    self.true_pos = (m.lat / 1e7, m.lng / 1e7)
                elif t == "GLOBAL_POSITION_INT":
                    self.pos = (m.lat / 1e7, m.lon / 1e7)
                    self.rel_alt = m.relative_alt / 1000.0
                elif t == "HEARTBEAT" and m.get_srcSystem() == self.mav.target_system and m.autopilot != mav.MAV_AUTOPILOT_INVALID:
                    self.armed = bool(m.base_mode & mav.MAV_MODE_FLAG_SAFETY_ARMED)
                    self.mode = self.mav.flightmode
                elif t == "NAMED_VALUE_FLOAT" and str(m.name).rstrip("\x00") == "GDN_SRC":
                    self.gdn_src = int(round(m.value))
                elif t == "STATUSTEXT":
                    self.texts.append((time.time(), str(m.text).rstrip("\x00")))
                elif t == "COMMAND_ACK":
                    self.acks.append((int(m.command), int(m.result)))
                elif t == "PARAM_VALUE":
                    self.params[str(m.param_id).rstrip("\x00")] = m.param_value
                elif t == "EKF_STATUS_REPORT":
                    self.ekf_flags = int(m.flags)

    def wait(self, pred, timeout, what):
        end = time.time() + timeout
        while time.time() < end:
            with self.lock:
                if pred():
                    return
            time.sleep(0.1)
        raise AssertionError(f"timed out waiting for {what} (mode={self.mode} armed={self.armed} alt={self.rel_alt} "
                             f"gdn={self.gdn_src} texts={[t for _, t in self.texts[-8:]]})")

    def set_param(self, name, value):
        for _ in range(5):
            with self.lock:
                self.params.pop(name, None)
            self.mav.mav.param_set_send(self.mav.target_system, self.mav.target_component, name.encode(), float(value),
                                        self.mavutil.mavlink.MAV_PARAM_TYPE_REAL32)
            end = time.time() + 3
            while time.time() < end:
                with self.lock:
                    v = self.params.get(name)
                if v is not None and abs(v - float(value)) < 1e-3:
                    return
                time.sleep(0.05)
        raise AssertionError(f"SITL did not confirm {name}={value}")

    def command(self, cmd, *params, timeout=10):
        with self.lock:
            self.acks.clear()
        p = list(params) + [0] * (7 - len(params))
        self.mav.mav.command_long_send(self.mav.target_system, self.mav.target_component, cmd, 0, *p)
        self.wait(lambda: any(c == cmd for c, _ in self.acks), timeout, f"ack of {cmd}")
        with self.lock:
            return [r for c, r in self.acks if c == cmd][0]

    def set_mode(self, mode):
        mapping = self.mav.mode_mapping()
        for _ in range(5):
            self.mav.set_mode(mapping[mode])
            try:
                self.wait(lambda: self.mode == mode, 5, f"mode {mode}")
                return
            except AssertionError:
                continue
        raise AssertionError(f"could not enter {mode}")

    def reboot(self):
        log("rebooting SITL")
        self.mav.mav.command_long_send(self.mav.target_system, self.mav.target_component,
                                       self.mavutil.mavlink.MAV_CMD_PREFLIGHT_REBOOT_SHUTDOWN, 0, 1, 0, 0, 0, 0, 0, 0)
        time.sleep(3)
        self.close()
        self.reset_state()
        time.sleep(3)
        self.open()
        self.wait(lambda: self.pos is not None and self.pos[0] != 0, 180, "position after reboot")


@unittest.skipUnless(CONN and FLY and ENABLED, "set MOUSE_SITL_CONNECTION, MOUSE_SITL_FLY=1 and MOUSE_SITL_GPS_DENIED=1")
class GpsDeniedSitl(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.sticks = CentredSticks()
        cls.obs = Observer(MONITOR)
        o = cls.obs
        # Fit the simulated sensors (what a technician does when installing them).
        for k, v in {"SIM_FLOW_ENABLE": 1, "FLOW_TYPE": 10, "RNGFND1_TYPE": 100, "RNGFND1_ORIENT": 25,
                     "RNGFND1_MAX": 40, "RNGFND1_MIN": 0, "SERIAL5_PROTOCOL": 0, "VISO_TYPE": 0, "SIM_GPS1_ENABLE": 1,
                     "FENCE_ENABLE": 0}.items():
            o.set_param(k, v)
        # Start every run like a vehicle that was never set up: source sets 2 and 3
        # empty (EKF3 then allocates no ExtNav buffers at boot, as on a fresh vehicle).
        for s in (2, 3):
            for f, v in (("POSXY", 0), ("VELXY", 0), ("POSZ", 1), ("VELZ", 0), ("YAW", 0)):
                o.set_param(f"EK3_SRC{s}_{f}", v)
        o.set_param("EK3_SRC_OPTIONS", 0)
        o.reboot()

    @classmethod
    def tearDownClass(cls):
        try:
            cls.obs.set_param("SIM_GPS1_ENABLE", 1)
        finally:
            cls.obs.close()
            cls.sticks.close()
            log("RESULTS", json.dumps(RESULTS))

    # --- the app's setup path --------------------------------------------
    def configure(self, expect_combination):
        o = self.obs
        o.close()  # the probe/param bridges use SERIAL0; keep the monitor link free of their traffic
        try:
            probe = bridge("mavlink_gps_denied.py", ["probe", "--connection", CONN, "--listen-s", "8"])
            self.assertTrue(probe.get("success"), probe)
            out = plan_for(probe)
            cap, plan = out["capability"], out["plan"]
            log("capability", cap["combination"], cap["summary"])
            self.assertEqual(cap["combination"], expect_combination, cap)
            self.assertTrue(plan["ok"], plan)
            for c in plan["changes"]:
                r = bridge("mavlink_params.py", ["set", "--connection", CONN, "--name", c["name"], "--value", str(c["value"]), "--timeout", "8"])
                self.assertTrue(r.get("success") and abs(r["value"] - c["value"]) < 1e-3, (c, r))
            log("applied", [(c["name"], c["value"]) for c in plan["changes"]])
            if plan["scriptParams"]:
                up = bridge("mavlink_gps_denied.py", ["install-script", "--connection", CONN, "--file", LUA, "--restart"], timeout=180)
                self.assertTrue(up.get("success"), up)
                log("script installed", up)
        finally:
            o.open()
        if plan["requiresReboot"]:
            o.reboot()
        return plan

    # --- flight ---------------------------------------------------------
    def takeoff_loiter(self):
        o = self.obs
        mav = o.mavutil.mavlink
        o.wait(lambda: o.ekf_flags is not None and (o.ekf_flags & 16), 180, "EKF absolute position")
        self.sticks.throttle = 1000
        o.set_mode("GUIDED")
        end = time.time() + 180
        while True:
            if o.command(mav.MAV_CMD_COMPONENT_ARM_DISARM, 1) == 0:
                break
            if time.time() > end:
                raise AssertionError(f"could not arm: {[t for _, t in o.texts[-6:]]}")
            time.sleep(3)
        self.assertEqual(o.command(mav.MAV_CMD_NAV_TAKEOFF, 0, 0, 0, 0, 0, 0, 10), 0)
        o.wait(lambda: o.rel_alt is not None and o.rel_alt > 9.0, 90, "10 m")
        self.sticks.throttle = 1500
        o.set_mode("LOITER")
        time.sleep(8)

    def gps_off_hold(self, expect_switch_text, bound_m, label):
        o = self.obs
        with o.lock:
            start = o.true_pos
            t_off = time.time()
        o.set_param("SIM_GPS1_ENABLE", 0)
        log(label, "GPS off")
        o.wait(lambda: any(expect_switch_text in t for ts, t in o.texts if ts >= t_off), 60, f"'{expect_switch_text}'")
        switch_s = [ts for ts, t in o.texts if ts >= t_off and expect_switch_text in t][0] - t_off
        max_d, modes = 0.0, set()
        end = time.time() + HOLD_S
        while time.time() < end:
            with o.lock:
                d = dist_m(start, o.true_pos)
                modes.add(o.mode)
            max_d = max(max_d, d)
            time.sleep(0.2)
        with o.lock:
            final_d = dist_m(start, o.true_pos)
            alt = o.rel_alt
        RESULTS[label] = {"switch_after_s": round(switch_s, 1), "max_drift_m": round(max_d, 2),
                          "final_drift_m": round(final_d, 2), "hold_s": HOLD_S, "modes": sorted(modes), "alt_m": alt,
                          "gdn_src": o.gdn_src, "texts": [t for ts, t in o.texts if ts >= t_off][:12]}
        log(label, RESULTS[label])
        o.set_param("SIM_GPS1_ENABLE", 1)
        self.assertEqual(modes, {"LOITER"}, "stayed in LOITER (no EKF failsafe) while GPS was off")
        self.assertLess(max_d, bound_m, f"{label}: true position held within {bound_m} m without GPS")

    def back_to_gps_and_land(self, expect_return_text):
        o = self.obs
        t_on = time.time()
        if expect_return_text:
            o.wait(lambda: any(expect_return_text in t for ts, t in o.texts if ts >= t_on), 90, f"'{expect_return_text}'")
        self.sticks.throttle = 1500
        o.set_mode("LAND")
        o.wait(lambda: o.armed is False, 180, "landed and disarmed")

    # --- scenarios (alphabetical order is the run order) -----------------
    def test_a_optical_flow_onboard_switcher(self):
        plan = self.configure("optflow")
        self.assertIn("optical flow", plan["sets"]["2"])
        o = self.obs
        o.wait(lambda: o.gdn_src == 1, 120, "on-board switcher reporting source set 1")
        self.takeoff_loiter()
        self.gps_off_hold("GDN: GPS lost, EKF source set 2", FLOW_BOUND_M, "A_flow_lua")
        self.assertEqual(o.gdn_src, 2)
        self.back_to_gps_and_land("GDN: GPS healthy, EKF source set 1")

    def test_b_optical_flow_server_monitor(self):
        o = self.obs
        o.set_param("GDN_ENABLE", 0)  # on-board switcher off: the server stream must switch
        stream = subprocess.Popen([sys.executable, os.path.join(SCRIPTS, "mavlink_telemetry_stream.py"), "--connection",
                                   STREAM_CONN, "--auto-ekf-source"], stdout=subprocess.PIPE, text=True)
        events = []

        def reader():
            for line in stream.stdout:
                if '"nav_event"' in line:
                    events.append(json.loads(line))
                    log("stream event", line.strip())
        threading.Thread(target=reader, daemon=True).start()
        try:
            time.sleep(8)
            self.takeoff_loiter()
            # The switch is confirmed by the FC's COMMAND_ACK, relayed as a "switched" event (no STATUSTEXT here).
            with o.lock:
                start = o.true_pos
            t_off = time.time()
            o.set_param("SIM_GPS1_ENABLE", 0)
            end = time.time() + 60
            while not any(e["event"] == "switched" and e.get("set") == 2 for e in events):
                self.assertLess(time.time(), end, f"no switch from the stream monitor: {events}")
                time.sleep(0.2)
            switch_s = time.time() - t_off
            max_d, modes = 0.0, set()
            end = time.time() + HOLD_S
            while time.time() < end:
                with o.lock:
                    max_d = max(max_d, dist_m(start, o.true_pos))
                    modes.add(o.mode)
                time.sleep(0.2)
            RESULTS["B_flow_server_monitor"] = {"switch_after_s": round(switch_s, 1), "max_drift_m": round(max_d, 2),
                                                "hold_s": HOLD_S, "modes": sorted(modes),
                                                "events": [e["event"] for e in events]}
            log("B_flow_server_monitor", RESULTS["B_flow_server_monitor"])
            o.set_param("SIM_GPS1_ENABLE", 1)
            self.assertEqual(modes, {"LOITER"})
            self.assertLess(max_d, FLOW_BOUND_M)
            end = time.time() + 60
            while not any(e["event"] == "switched" and e.get("set") == 1 for e in events):
                self.assertLess(time.time(), end, f"stream monitor did not return to GPS: {events}")
                time.sleep(0.2)
            self.back_to_gps_and_land(None)
        finally:
            stream.terminate()
            stream.wait(timeout=10)
            o.set_param("GDN_ENABLE", 1)

    def test_c_extnav_onboard_switcher(self):
        o = self.obs
        o.set_param("VISO_TYPE", 2)  # fit the (simulated) VIO: motion capture on SERIAL5
        o.set_param("SERIAL5_PROTOCOL", 2)
        o.reboot()
        plan = self.configure("extnav+optflow")
        self.assertIn("external nav", plan["sets"]["2"])
        self.assertIn("optical flow", plan["sets"]["3"])
        o.wait(lambda: o.gdn_src == 1, 120, "on-board switcher reporting source set 1")
        self.takeoff_loiter()
        self.gps_off_hold("GDN: GPS lost, EKF source set 2", EXTNAV_BOUND_M, "C_extnav_lua")
        self.back_to_gps_and_land("GDN: GPS healthy, EKF source set 1")


if __name__ == "__main__":
    unittest.main()
