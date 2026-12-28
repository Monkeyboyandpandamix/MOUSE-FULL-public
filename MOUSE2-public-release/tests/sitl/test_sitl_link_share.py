"""Link share end to end (RI-S5b) against ArduCopter SITL.

SITL's TCP ports accept one client each, like a serial port. The share owns
one of them and serves it on 127.0.0.1; through it, at the same time:
  * the telemetry stream (scripts/mavlink_telemetry_stream.py), which also
    sends the ground-station heartbeat,
  * a persistent manual-control session (mavlink_vehicle_control.py manual-session),
  * one-shot mode changes (mavlink_vehicle_control.py action),
  * an observer that checks every frame it gets passes CRC and watches the
    RC override that MANUAL_CONTROL produces.
The vehicle stays disarmed: nothing flies.

Opt-in: MOUSE_SITL_SHARE_LINK=tcp:127.0.0.1:<a SITL port nobody else uses>.
Prints measured numbers (override gaps, frame counts).
"""
import json
import os
import pathlib
import socket
import subprocess
import sys
import threading
import time
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
LINK = os.environ.get("MOUSE_SITL_SHARE_LINK")
SCRIPTS = ROOT / "scripts"
COPTER_STABILIZE, COPTER_ALT_HOLD = 0, 2


def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    p = s.getsockname()[1]
    s.close()
    return p


class Lines:
    """JSON lines from a child's stdout, collected on a thread."""

    def __init__(self, proc):
        self.items = []
        self.lock = threading.Lock()
        threading.Thread(target=self._run, args=(proc,), daemon=True).start()

    def _run(self, proc):
        for line in proc.stdout:
            try:
                obj = json.loads(line)
            except ValueError:
                continue
            with self.lock:
                self.items.append(obj)

    def find(self, pred):
        with self.lock:
            return [x for x in self.items if pred(x)]

    def wait(self, pred, timeout):
        end = time.time() + timeout
        while time.time() < end:
            hit = self.find(pred)
            if hit:
                return hit[0]
            time.sleep(0.05)
        return None


@unittest.skipUnless(LINK, "set MOUSE_SITL_SHARE_LINK to an unused SITL TCP port")
class LinkShareSitl(unittest.TestCase):
    def setUp(self):
        self.procs = []
        self.port = free_port()
        self.share = self.spawn([sys.executable, str(SCRIPTS / "mavlink_link_share.py"),
                                 "--connection", LINK, "--listen-port", str(self.port)])
        self.share_out = Lines(self.share)
        ready = self.share_out.wait(lambda x: x.get("type") in ("ready", "error"), 20)
        self.assertEqual((ready or {}).get("type"), "ready", f"share did not start: {ready}")
        self.shared = f"tcp:127.0.0.1:{self.port}"

    def tearDown(self):
        for p in reversed(self.procs):
            if p.poll() is None:
                p.terminate()
                try:
                    p.wait(5)
                except subprocess.TimeoutExpired:
                    p.kill()
                    p.wait()
            for f in (p.stdin, p.stdout):
                if f:
                    f.close()

    def spawn(self, argv, stdin=False):
        p = subprocess.Popen(argv, cwd=str(ROOT), stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                             stdin=subprocess.PIPE if stdin else subprocess.DEVNULL, text=True)
        self.procs.append(p)
        return p

    def action(self, mode):
        r = subprocess.run([sys.executable, str(SCRIPTS / "mavlink_vehicle_control.py"), "action",
                            "--connection", self.shared, "--action", "set_mode", "--mode", mode],
                           cwd=str(ROOT), capture_output=True, text=True, timeout=60)
        out = [json.loads(x) for x in r.stdout.splitlines() if x.strip().startswith("{")]
        return out[-1] if out else {"success": False, "error": r.stderr[-300:]}

    def test_stream_manual_session_and_commands_share_one_exclusive_link(self):
        from pymavlink import mavutil

        # Observer: a share client like any other.
        obs = mavutil.mavlink_connection(self.shared, source_system=251, source_component=1)
        self.assertIsNotNone(obs.wait_heartbeat(timeout=20), "no heartbeat through the share")
        obs.mav.request_data_stream_send(obs.target_system, obs.target_component,
                                         mavutil.mavlink.MAV_DATA_STREAM_RC_CHANNELS, 10, 1)

        stream = self.spawn([sys.executable, str(SCRIPTS / "mavlink_telemetry_stream.py"), "--connection", self.shared])
        stream_out = Lines(stream)
        self.assertIsNotNone(stream_out.wait(lambda x: "latitude" in x or x.get("type") == "telemetry", 30),
                             f"no telemetry rows through the share: {stream_out.find(lambda x: True)[:3]}")

        manual = self.spawn([sys.executable, str(SCRIPTS / "mavlink_vehicle_control.py"), "manual-session",
                             "--connection", self.shared, "--idle-exit-ms", "4000"], stdin=True)
        manual_out = Lines(manual)
        self.assertIsNotNone(manual_out.wait(lambda x: x.get("ready"), 20), "manual session never ready")

        def feed(z, seconds):
            end = time.time() + seconds
            while time.time() < end:  # the UI sends a setpoint every ~100 ms
                manual.stdin.write(json.dumps({"x": 0, "y": 0, "z": z, "r": 0, "buttons": 0, "ttlMs": 500}) + "\n")
                manual.stdin.flush()
                time.sleep(0.1)

        feeder = threading.Thread(target=feed, args=(700, 6.0))
        feeder.start()

        # Meanwhile: one-shot commands through the same link.
        results = [self.action("ALT_HOLD"), self.action("STABILIZE")]

        # Watch the throttle override and every frame's CRC.
        rc_times, modes = [], set()
        end = time.time() + 4.0
        while time.time() < end:
            m = obs.recv_match(type=["RC_CHANNELS", "HEARTBEAT"], blocking=True, timeout=1)
            if not m:
                continue
            if m.get_type() == "HEARTBEAT" and m.get_srcSystem() == obs.target_system:
                modes.add(m.custom_mode)
            elif m.get_type() == "RC_CHANNELS" and m.chan3_raw >= 1600:
                rc_times.append(time.time())
        feeder.join()
        errors = obs.mav.total_receive_errors
        obs.close()

        for r in results:
            self.assertTrue(r.get("success"), f"command through the share failed: {r}")
        self.assertGreater(len(rc_times), 10, "the throttle override never reached the vehicle")
        gaps = [b - a for a, b in zip(rc_times, rc_times[1:])]
        status = self.share_out.find(lambda x: x.get("type") == "status")
        print(f"\n  link share: override seen {len(rc_times)} times in 4 s, largest gap {max(gaps):.2f} s; "
              f"modes seen {sorted(modes)}; observer CRC errors {errors}; last share status {status[-1] if status else None}")
        self.assertLess(max(gaps), 0.6, "the override must be continuous, not bursts")
        self.assertEqual(errors, 0, "no corrupted or interleaved frames")
        self.assertIn(COPTER_STABILIZE, modes)
        self.assertGreaterEqual(stream.poll() is None, True, "the stream kept running")
        last = status[-1] if status else {}
        self.assertGreaterEqual(last.get("clients", 0), 3)


if __name__ == "__main__":
    unittest.main()
