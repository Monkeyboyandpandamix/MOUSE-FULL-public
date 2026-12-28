"""RI-S5b: one exclusive MAVLink link shared with several local clients (scripts/mavlink_link_share.py)."""
import os
import socket
import sys
import threading
import time
import unittest
from collections import deque

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "scripts"))
import mavlink_link_share as ls  # noqa: E402


def v2(seq, payload_len=9, signed=False, fill=0x11):
    """A MAVLink2-shaped frame (the framer only reads the header; CRC bytes are filler)."""
    incompat = 0x01 if signed else 0x00
    hdr = bytes([0xFD, payload_len, incompat, 0, seq & 0xFF, 1, 1, 0, 0, 0])
    body = bytes([fill]) * payload_len + b"\xaa\xbb"
    return hdr + body + (bytes([0x5A]) * 13 if signed else b"")


def v1(seq, payload_len=9):
    return bytes([0xFE, payload_len, seq & 0xFF, 1, 1, 0]) + bytes([0x22]) * payload_len + b"\xcc\xdd"


class FakeVehicle:
    def __init__(self):
        self.inbox = deque()
        self.written = []
        self.lock = threading.Lock()

    def feed(self, data):
        with self.lock:
            self.inbox.append(data)

    def recv(self, n):
        with self.lock:
            return self.inbox.popleft() if self.inbox else b""

    def write(self, buf):
        with self.lock:
            self.written.append(bytes(buf))

    def written_bytes(self):
        with self.lock:
            return b"".join(self.written)


def read_exactly(sock, n, timeout=3.0):
    sock.settimeout(timeout)
    out = b""
    while len(out) < n:
        chunk = sock.recv(n - len(out))
        if not chunk:
            break
        out += chunk
    return out


def wait_for(pred, timeout=3.0):
    end = time.time() + timeout
    while time.time() < end:
        if pred():
            return True
        time.sleep(0.01)
    return False


class FramerTests(unittest.TestCase):
    def test_whole_frames_across_chunks(self):
        f = ls.Framer()
        a, b = v2(1), v1(2)
        data = a + b
        out = []
        for i in range(0, len(data), 3):
            out += f.push(data[i:i + 3])
        self.assertEqual(out, [a, b])

    def test_signed_frame_keeps_signature(self):
        f = ls.Framer()
        s = v2(3, signed=True)
        self.assertEqual(f.push(s), [s])
        self.assertEqual(len(s), 10 + 9 + 2 + 13)

    def test_resyncs_after_garbage(self):
        f = ls.Framer()
        a = v2(4)
        self.assertEqual(f.push(b"\x00\x01garbage" + a), [a])
        self.assertGreater(f.skipped, 0)

    def test_unknown_incompat_flag_is_not_a_frame(self):
        f = ls.Framer()
        bad = bytearray(v2(5))
        bad[2] = 0x02
        good = v2(6)
        self.assertEqual(f.push(bytes(bad) + good), [good])


class LinkShareTests(unittest.TestCase):
    def setUp(self):
        self.vehicle = FakeVehicle()
        self.share = ls.LinkShare(self.vehicle, "127.0.0.1", 0)
        self.statuses = []
        self.thread = threading.Thread(target=self.share.serve, kwargs={"status_every": 0.2, "on_status": self.statuses.append}, daemon=True)
        self.thread.start()
        self.socks = []

    def tearDown(self):
        for s in self.socks:
            s.close()
        self.share.close()
        self.share.stop.set()
        self.thread.join(timeout=3)
        self.share.wake_r.close()
        self.share.wake_w.close()

    def client(self):
        s = socket.create_connection(("127.0.0.1", self.share.port), timeout=3)
        self.socks.append(s)
        return s

    def test_listens_on_loopback_only(self):
        self.assertEqual(self.share.server.getsockname()[0], "127.0.0.1")

    def test_vehicle_frames_reach_every_client(self):
        a, b = self.client(), self.client()
        self.assertTrue(wait_for(lambda: self.share.status()["clients"] == 2))
        frames = v2(1) + v1(2) + v2(3, signed=True)
        # Split mid-frame, as a serial port delivers bytes.
        self.vehicle.feed(frames[:7])
        self.vehicle.feed(frames[7:])
        self.assertEqual(read_exactly(a, len(frames)), frames)
        self.assertEqual(read_exactly(b, len(frames)), frames)

    def test_client_frames_never_interleave(self):
        a, b = self.client(), self.client()
        self.assertTrue(wait_for(lambda: self.share.status()["clients"] == 2))
        fa = [v2(i, fill=0xA0) for i in range(50)]
        fb = [v2(i, fill=0xB0) for i in range(50)]

        def send_split(sock, frames):
            for f in frames:  # every frame in two writes, racing the other client
                sock.sendall(f[:5])
                time.sleep(0.0005)
                sock.sendall(f[5:])

        ta = threading.Thread(target=send_split, args=(a, fa))
        tb = threading.Thread(target=send_split, args=(b, fb))
        ta.start(), tb.start(), ta.join(), tb.join()
        total = sum(len(f) for f in fa + fb)
        self.assertTrue(wait_for(lambda: len(self.vehicle.written_bytes()) >= total, 5))
        got = ls.Framer().push(self.vehicle.written_bytes())
        self.assertEqual(sorted(got), sorted(fa + fb))  # every frame whole, none mixed
        self.assertEqual([f for f in got if f[10] == 0xA0], fa)  # each client's order kept
        self.assertEqual([f for f in got if f[10] == 0xB0], fb)

    def test_slow_client_does_not_hold_up_others(self):
        slow = socket.socket()
        slow.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 4096)
        slow.connect(("127.0.0.1", self.share.port))
        self.socks.append(slow)
        fast = self.client()
        self.assertTrue(wait_for(lambda: self.share.status()["clients"] == 2))
        frame = v2(0, payload_len=200)
        n = 2000
        received = bytearray()

        def drain():
            fast.settimeout(5)
            while len(received) < n * len(frame):
                try:
                    chunk = fast.recv(65536)
                except socket.timeout:
                    return
                if not chunk:
                    return
                received.extend(chunk)

        t = threading.Thread(target=drain)
        t.start()
        for _ in range(n // 5):  # ~1 KB bursts, a fast serial link's worth
            self.vehicle.feed(frame * 5)
            time.sleep(0.001)
        t.join(timeout=10)
        # A stalled client must not block the others: a blocking send would leave the fast client
        # with almost nothing. Under heavy host load the fast client may itself fall behind its
        # buffer for a moment and lose a few whole frames (the designed behaviour), so not 100 %.
        self.assertGreaterEqual(len(received), 0.9 * n * len(frame), "the fast client kept receiving")
        self.assertTrue(all(x == frame for x in ls.Framer().push(bytes(received))), "whole frames only")
        # What the slow client did get is whole frames.
        slow.setblocking(False)
        got = bytearray()
        try:
            while True:
                chunk = slow.recv(65536)
                if not chunk:
                    break
                got.extend(chunk)
        except BlockingIOError:
            pass
        self.assertTrue(all(x == frame for x in ls.Framer().push(bytes(got))))

    def test_backed_up_client_drops_whole_frames(self):
        """Deterministic: a client whose queue is full loses whole frames; another client keeps all of them."""
        class Stuck:
            def fileno(self):
                return 10_001

        class Open(Stuck):
            def fileno(self):
                return 10_002

        stuck, other = ls.Client(Stuck()), ls.Client(Open())
        self.share.buffer_limit = 1000
        with self.share.lock:
            self.share.clients[10_001] = stuck
            self.share.clients[10_002] = other
        frame = v2(0, payload_len=200)  # 212 bytes
        self.share.fan_out([frame] * 4)  # 848 bytes: fits
        with self.share.lock:
            other.out.clear()
            other.out_bytes = 0
        self.share.fan_out([frame] * 3)  # stuck has room for none of these
        with self.share.lock:
            self.assertEqual(stuck.dropped, 3)
            self.assertEqual(list(stuck.out), [frame] * 4)
            self.assertEqual(stuck.out_bytes, 848)
            self.assertEqual(list(other.out), [frame] * 3)
            self.assertEqual(other.dropped, 0)
            self.share.clients.pop(10_001)
            self.share.clients.pop(10_002)

    def test_client_limit(self):
        for _ in range(ls.MAX_CLIENTS):
            self.client()
        self.assertTrue(wait_for(lambda: self.share.status()["clients"] == ls.MAX_CLIENTS))
        extra = self.client()
        extra.settimeout(2)
        self.assertEqual(extra.recv(1), b"")  # closed by the share
        self.assertEqual(self.share.status()["clients"], ls.MAX_CLIENTS)

    def test_status_reports(self):
        self.client()
        self.vehicle.feed(v2(1))
        self.assertTrue(wait_for(lambda: any(s["framesDown"] >= 1 for s in self.statuses), 3))
        st = self.statuses[-1]
        self.assertEqual(st["type"], "status")
        self.assertEqual(st["port"], self.share.port)


class VehicleErrorTests(unittest.TestCase):
    def test_vehicle_error_stops_and_reports(self):
        class Broken(FakeVehicle):
            def recv(self, n):
                raise OSError("device disconnected")

        share = ls.LinkShare(Broken(), "127.0.0.1", 0)
        t = threading.Thread(target=share.serve, kwargs={"on_status": lambda s: None}, daemon=True)
        t.start()
        t.join(timeout=3)
        self.assertFalse(t.is_alive())
        self.assertIn("device disconnected", share.error)
        share.wake_r.close()
        share.wake_w.close()


if __name__ == "__main__":
    unittest.main()
