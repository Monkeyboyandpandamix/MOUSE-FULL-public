"""SITL: critical-motor auto-LAND (owner decision 2026-12-08).

A hexa X (SITL "hexax") flying at 30 m loses motor 1 (SIM_ENGINE_FAIL=bit0,
SIM_ENGINE_MUL=0). The server's own telemetry stream + motor pipeline +
auto-LAND (tests/sitl/motor_autoland_driver.ts: the code that runs with no
browser open) must:
  - in GUIDED and in AUTO: count down 5 s, then command LAND (the vehicle's
    mode becomes LAND);
  - in ALT_HOLD and STABILIZE: alert only (skipped: the pilot is flying); the
    mode is not changed for 12 s after the alert.

Opt-in, starts its own SITL per scenario (fresh EEPROM in a temp dir), real time
(the countdown is wall-clock):

    MOUSE_SITL_BINARY=.../arducopter MOUSE_SITL_ARDUPILOT=.../ardupilot \\
    MOUSE_SITL_FLY=1 MOUSE_SITL_INSTANCE=40 PYTHON_PATH=<python with pymavlink> \\
    python -m unittest tests.sitl.test_sitl_motor_autoland -v

Ports: 5760+10*I commands (takeoff/mode via scripts/mavlink_vehicle_control.py,
and the server's LAND), 5762+10*I this test's monitor, 5763+10*I the server's
telemetry stream, RC input UDP 5501+10*I.
"""
import json
import os
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import unittest

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
SCRIPTS = os.path.join(ROOT, "scripts")
BINARY = os.environ.get("MOUSE_SITL_BINARY", "").strip()
APDIR = os.environ.get("MOUSE_SITL_ARDUPILOT", "").strip()
FLY = os.environ.get("MOUSE_SITL_FLY", "").strip() == "1"
INSTANCE = int(os.environ.get("MOUSE_SITL_INSTANCE", "40"))
PORT0 = 5760 + 10 * INSTANCE
CONN = f"tcp:127.0.0.1:{PORT0}"
MONITOR = f"tcp:127.0.0.1:{PORT0 + 2}"
STREAM = f"tcp:127.0.0.1:{PORT0 + 3}"
RC_PORT = 5501 + 10 * INSTANCE
ALT = 30.0
PY = os.environ.get("PYTHON_PATH") or sys.executable


def bridge(script, args, timeout=120):
    proc = subprocess.run([PY, os.path.join(SCRIPTS, script), *args, "--connection", CONN],
                          capture_output=True, text=True, timeout=timeout)
    lines = [l for l in proc.stdout.strip().splitlines() if l.strip().startswith("{")]
    if not lines:
        raise AssertionError(f"{script} {args}: no JSON\nstdout={proc.stdout}\nstderr={proc.stderr[-2000:]}")
    return json.loads(lines[-1])


def action(name, **kw):
    args = ["action", "--action", name, "--timeout", "15"]
    for k, v in kw.items():
        args += [f"--{k}", str(v)]
    return bridge("mavlink_vehicle_control.py", args)


class Sticks:
    def __init__(self):
        self.throttle = 1000
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.stop = threading.Event()
        self.thread = threading.Thread(target=self.run, daemon=True)
        self.thread.start()

    def run(self):
        while not self.stop.is_set():
            self.sock.sendto(struct.pack("<8H", 1500, 1500, self.throttle, 1500, 1000, 1000, 1000, 1000), ("127.0.0.1", RC_PORT))
            time.sleep(0.02)

    def close(self):
        self.stop.set()
        self.thread.join(timeout=1)
        self.sock.close()


class Sitl:
    def __init__(self):
        self.dir = tempfile.mkdtemp(prefix="mouse-sitl-autoland-")
        parm = os.path.join(self.dir, "defaults.parm")
        with open(parm, "w") as out:
            for f in ("copter.parm", "copter-hexa.parm", "copter-X.parm"):
                with open(os.path.join(APDIR, "Tools", "autotest", "default_params", f)) as src:
                    out.write(src.read() + "\n")
        self.log = open(os.path.join(self.dir, "sitl.log"), "w")
        self.proc = subprocess.Popen([BINARY, "--model", "hexax", "--speedup", "1", f"-I{INSTANCE}", "--defaults", parm],
                                     cwd=self.dir, stdout=self.log, stderr=subprocess.STDOUT)

    def close(self):
        if self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                self.proc.kill()
        self.log.close()
        shutil.rmtree(self.dir, ignore_errors=True)


class Monitor:
    def __init__(self):
        from pymavlink import mavutil
        self.mavutil = mavutil
        deadline = time.time() + 300
        while True:  # SERIAL1 opens after a client has connected to SERIAL0
            try:
                first = mavutil.mavlink_connection(CONN, autoreconnect=False)
                if first.wait_heartbeat(timeout=60) is not None:
                    first.close()
                    break
                first.close()
            except OSError:
                pass
            if time.time() > deadline:
                raise AssertionError("SITL never answered on SERIAL0")
            time.sleep(2)
        time.sleep(1)
        self.mav = mavutil.mavlink_connection(MONITOR, autoreconnect=True, source_system=254)
        if self.mav.wait_heartbeat(timeout=60) is None:
            raise AssertionError("no heartbeat on the monitor link")
        self.mav.mav.command_long_send(self.mav.target_system, self.mav.target_component,
                                       mavutil.mavlink.MAV_CMD_SET_MESSAGE_INTERVAL, 0, 33, 200_000, 0, 0, 0, 0, 0)
        self.rel_alt = None
        self.armed = None
        self.mode = None
        self.modes = []  # (wall s, mode)
        self.texts = []

    def pump(self, seconds):
        end = time.time() + seconds
        while time.time() < end:
            m = self.mav.recv_match(blocking=True, timeout=0.2)
            if m is None:
                continue
            t = m.get_type()
            if t == "GLOBAL_POSITION_INT":
                self.rel_alt = m.relative_alt / 1000.0
            elif t == "STATUSTEXT":
                self.texts.append(m.text)
            elif t == "HEARTBEAT" and m.get_srcSystem() == self.mav.target_system and m.autopilot != 8:
                self.armed = bool(m.base_mode & 128)
                mode = self.mav.flightmode
                if mode != self.mode:
                    self.modes.append((time.time(), mode))
                self.mode = mode

    def wait_for(self, pred, wall_s, what):
        end = time.time() + wall_s
        while time.time() < end:
            self.pump(0.3)
            if pred():
                return
        raise AssertionError(f"timed out waiting for {what}: alt={self.rel_alt} armed={self.armed} mode={self.mode} texts={self.texts[-5:]}")

    def set_param(self, name, value):
        for _ in range(5):
            self.mav.mav.param_set_send(self.mav.target_system, self.mav.target_component, name.encode(), float(value),
                                        self.mavutil.mavlink.MAV_PARAM_TYPE_REAL32)
            end = time.time() + 5
            while time.time() < end:
                msg = self.mav.recv_match(type="PARAM_VALUE", blocking=True, timeout=1)
                if msg is None:
                    continue
                pid = (msg.param_id.decode() if isinstance(msg.param_id, bytes) else str(msg.param_id)).rstrip("\x00")
                if pid == name and abs(msg.param_value - float(value)) < 1e-3:
                    return
        raise AssertionError(f"SITL did not confirm {name}={value}")

    def upload_mission(self, items):
        """items: (command, lat, lon, alt) after a home item 0 (MAVLink mission protocol, INT items)."""
        mavutil = self.mavutil
        m = self.mav
        seq = [(16, 0, 0, 0)] + items
        m.mav.mission_count_send(m.target_system, m.target_component, len(seq), 0)
        end = time.time() + 30
        sent = set()
        while time.time() < end:
            r = m.recv_match(type=["MISSION_REQUEST_INT", "MISSION_REQUEST", "MISSION_ACK"], blocking=True, timeout=1)
            if r is None:
                continue
            if r.get_type() == "MISSION_ACK":
                if r.type != 0:
                    raise AssertionError(f"mission refused: {r.type}")
                return
            i = r.seq
            cmd, lat, lon, alt = seq[i]
            m.mav.mission_item_int_send(m.target_system, m.target_component, i, 3, cmd, 0, 1, 0, 0, 0, 0,
                                        int(lat * 1e7), int(lon * 1e7), alt, 0)
            sent.add(i)
        raise AssertionError(f"mission upload timed out (sent {sorted(sent)})")

    def close(self):
        self.mav.close()


def start_driver():
    data = tempfile.mkdtemp(prefix="mouse-autoland-data-")
    env = dict(os.environ, DATA_DIR=data, PYTHON_PATH=PY)
    driver = subprocess.Popen(["node", "--import", "tsx", os.path.join(ROOT, "tests", "sitl", "motor_autoland_driver.ts"), STREAM, CONN],
                              cwd=ROOT, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, env=env)
    events = []

    def read():
        for line in driver.stdout:
            try:
                events.append(json.loads(line))
            except ValueError:
                pass

    threading.Thread(target=read, daemon=True).start()
    return driver, events, data


@unittest.skipUnless(BINARY and APDIR and FLY, "set MOUSE_SITL_BINARY, MOUSE_SITL_ARDUPILOT and MOUSE_SITL_FLY=1")
class MotorAutoLandSitl(unittest.TestCase):
    results = {}

    def scenario(self, mode):
        sitl = Sitl()
        sticks = Sticks()
        veh = driver = None
        data = None
        try:
            veh = Monitor()
            self.assertTrue(action("set_mode", mode="GUIDED").get("success"))
            deadline = time.time() + 400
            while not action("arm").get("success"):
                if time.time() > deadline:
                    self.fail(f"never armed: mode={veh.mode} texts={veh.texts[-8:]}")
                veh.pump(3)
                if veh.mode != "GUIDED":  # a fresh SITL can come up in another mode: re-assert GUIDED before arming
                    action("set_mode", mode="GUIDED")
            self.assertTrue(action("takeoff", altitude=ALT).get("success"))
            veh.wait_for(lambda: (veh.rel_alt or 0) > ALT - 1.5, 240, "climb")
            sticks.throttle = 1500
            if mode == "AUTO":
                from pymavlink import mavutil  # noqa: F401
                veh.pump(1)
                pos = veh.mav.recv_match(type="GLOBAL_POSITION_INT", blocking=True, timeout=5)
                lat, lon = pos.lat / 1e7, pos.lon / 1e7
                veh.upload_mission([(16, lat + 0.0015, lon, ALT), (17, lat + 0.0015, lon, ALT)])  # WAYPOINT ~167 m N, LOITER_UNLIM
                self.assertTrue(action("set_mode", mode="AUTO").get("success"))
            elif mode != "GUIDED":
                self.assertTrue(action("set_mode", mode=mode).get("success"))
            veh.wait_for(lambda: veh.mode == mode, 20, f"mode {mode}")
            driver, events, data = start_driver()
            veh.wait_for(lambda: any(e.get("type") == "driver_ready" for e in events), 120, "driver")
            veh.pump(8)  # stream connected, frame rows in
            self.assertFalse([e for e in events if e.get("type") == "motor_alert" and e.get("alert")], "false alarm before the failure")
            veh.set_param("SIM_ENGINE_MUL", 0)
            veh.set_param("SIM_ENGINE_FAIL", 1)
            failed_at = time.time()
            alert_ev = lambda: next((e for e in events if e.get("type") == "motor_alert" and (e.get("alert") or {}).get("level") == "critical"), None)  # noqa: E731
            veh.wait_for(lambda: alert_ev() is not None, 60, "critical motor alert")
            al = lambda ph: next((e for e in events if e.get("type") == "motor_autoland" and e.get("phase") == ph), None)  # noqa: E731
            veh.wait_for(lambda: al("countdown") or al("skipped"), 10, "auto-land decision")
            out = {"mode": mode, "alertAfterFailureS": round(alert_ev()["wallMs"] / 1000 - failed_at, 2),
                   "alert": {k: alert_ev()["alert"][k] for k in ("level", "action", "source", "motor")}}
            if mode in ("GUIDED", "AUTO"):
                cd = al("countdown")
                self.assertIsNotNone(cd, [e for e in events if e.get("type") == "motor_autoland"])
                veh.wait_for(lambda: al("result") is not None, 30, "LAND result")
                veh.wait_for(lambda: veh.mode == "LAND", 10, "vehicle in LAND")
                land_seen = next(t for t, m in veh.modes if m == "LAND")
                out.update({
                    "countdownToCommandS": round((al("commanded")["wallMs"] - cd["wallMs"]) / 1000, 2),
                    "countdownToLandModeS": round(land_seen - cd["wallMs"] / 1000, 2),
                    "landConfirmed": al("result")["confirmed"], "ackName": al("result").get("ackName"),
                    "altAtLandM": veh.rel_alt,
                })
                self.assertGreaterEqual(out["countdownToCommandS"], 4.9)
                self.assertLessEqual(out["countdownToCommandS"], 6.0)
                self.assertTrue(out["landConfirmed"], al("result"))
            else:
                sk = al("skipped")
                self.assertIsNotNone(sk, [e for e in events if e.get("type") == "motor_autoland"])
                self.assertIsNone(al("countdown"))
                veh.pump(12)
                self.assertIsNone(al("commanded"), "never commanded over a pilot")
                self.assertEqual(veh.mode, mode, f"mode changed: {veh.modes}")
                self.assertNotIn("LAND", [m for t, m in veh.modes if t >= failed_at])
                out.update({"skipReason": sk.get("reason"), "modeAfter12S": veh.mode})
            print(f"\n[auto-land {mode}] {out}", flush=True)
            MotorAutoLandSitl.results[mode] = out
        finally:
            if driver:
                driver.terminate()
                try:
                    driver.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    driver.kill()
            if veh:
                veh.close()
            sticks.close()
            sitl.close()
            if data:
                shutil.rmtree(data, ignore_errors=True)

    def test_1_guided_lands(self):
        self.scenario("GUIDED")

    def test_2_auto_lands(self):
        self.scenario("AUTO")

    def test_3_alt_hold_alert_only(self):
        self.scenario("ALT_HOLD")

    def test_4_stabilize_alert_only(self):
        self.scenario("STABILIZE")
