"""Companion side of the remote link (scripts/companion/remote_link.py): URL and TLS
rules, the WebSocket client against a small in-process server, certificate
pinning, the credential file and the no-stale-data rule. No pymavlink needed."""
import base64
import hashlib
import json
import os
import shutil
import socket
import ssl
import struct
import subprocess
import sys
import tempfile
import threading
import time
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "scripts", "companion"))
import remote_link as rl  # noqa: E402

GUID = b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
CRED = "mrl1_0123456789abcdef_" + "A" * 43


def server_frame(op, payload, fin=True):
    n = len(payload)
    h = bytes([(0x80 if fin else 0) | op])
    if n < 126:
        h += bytes([n])
    elif n < 65536:
        h += bytes([126]) + struct.pack("!H", n)
    else:
        h += bytes([127]) + struct.pack("!Q", n)
    return h + payload


def read_client_frame(conn):
    def take(n):
        b = b""
        while len(b) < n:
            c = conn.recv(n - len(b))
            if not c:
                raise EOFError
            b += c
        return b
    b0, b1 = take(2)
    assert b1 & 0x80, "client frames must be masked"
    n = b1 & 0x7F
    if n == 126:
        n = struct.unpack("!H", take(2))[0]
    elif n == 127:
        n = struct.unpack("!Q", take(8))[0]
    mask = take(4)
    data = bytes(c ^ mask[i % 4] for i, c in enumerate(take(n)))
    return b0 & 0x0F, data


class FakeServer:
    """Accepts one connection, records the handshake and runs `script(conn)`."""

    def __init__(self, script, status=101, tls=None):
        self.script, self.status, self.tls = script, status, tls
        self.listener = socket.socket()
        self.listener.bind(("127.0.0.1", 0))
        self.listener.listen(1)
        self.port = self.listener.getsockname()[1]
        self.request = b""
        self.after_handshake = b""
        self.error = None
        self.thread = threading.Thread(target=self.serve, daemon=True)
        self.thread.start()

    def serve(self):
        try:
            conn, _ = self.listener.accept()
            if self.tls:
                conn = self.tls.wrap_socket(conn, server_side=True)
            conn.settimeout(5)
            while b"\r\n\r\n" not in self.request:
                chunk = conn.recv(4096)
                if not chunk:
                    return
                self.request += chunk
            if self.status != 101:
                conn.sendall(b"HTTP/1.1 %d No\r\nContent-Length: 0\r\nConnection: close\r\n\r\n" % self.status)
                conn.close()
                return
            key = [l.split(b":", 1)[1].strip() for l in self.request.split(b"\r\n") if l.lower().startswith(b"sec-websocket-key:")][0]
            accept = base64.b64encode(hashlib.sha1(key + GUID).digest())
            conn.sendall(b"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + b"\r\n\r\n")
            self.script(conn)
            conn.close()
        except Exception as e:  # recorded for the test to see
            self.error = e
        finally:
            self.listener.close()


def cfg(port, scheme="http", **extra):
    return {"server": "%s://127.0.0.1:%d" % (scheme, port), "credential": CRED, **extra}


class UrlAndPin(unittest.TestCase):
    def test_tls_required_except_loopback(self):
        self.assertEqual(rl.parse_server("https://gcs.example.com"), (True, "gcs.example.com", 443))
        self.assertEqual(rl.parse_server("http://127.0.0.1:5000"), (False, "127.0.0.1", 5000))
        self.assertEqual(rl.parse_server("http://localhost:5000")[0], False)
        for bad in ("http://gcs.example.com", "http://10.0.0.2:5000", "ftp://x", "https://u:p@gcs.example.com", "https://gcs.example.com/?token=x"):
            with self.assertRaises(ValueError, msg=bad):
                rl.parse_server(bad)

    def test_pin_format(self):
        h = "ab" * 32
        self.assertEqual(rl.normalize_pin("AB:" * 31 + "AB"), h)
        self.assertEqual(rl.normalize_pin("sha256/" + h), h)
        self.assertIsNone(rl.normalize_pin(None))
        with self.assertRaises(ValueError):
            rl.normalize_pin("abc")

    def test_mask(self):
        for n in (0, 1, 3, 4, 5, 293, 70000):
            data, mask = os.urandom(n), os.urandom(4)
            self.assertEqual(rl.mask_bytes(data, mask), bytes(c ^ mask[i % 4] for i, c in enumerate(data)))


class WebSocketClient(unittest.TestCase):
    def test_handshake_carries_credential_in_header_only_and_relays_binary(self):
        got = {}

        def script(conn):
            conn.sendall(server_frame(rl.OP_PING, b"hi"))
            got["pong"] = read_client_frame(conn)
            conn.sendall(server_frame(rl.OP_BINARY, b"\xfd\x01", fin=False) + server_frame(rl.OP_CONT, b"\x02"))
            got["up"] = read_client_frame(conn)
            conn.sendall(server_frame(rl.OP_CLOSE, struct.pack("!H", 4403) + b"device revoked"))
            got["close"] = read_client_frame(conn)

        srv = FakeServer(script)
        ws = rl.WebSocket.connect(cfg(srv.port))
        self.assertEqual(ws.recv_message(), (rl.OP_PING, b""))
        self.assertEqual(ws.recv_message(), (rl.OP_BINARY, b"\xfd\x01\x02"))
        ws.send_binary(b"\xfe\x00")
        with self.assertRaises(rl.LinkError) as cm:
            ws.recv_message()
        self.assertEqual(cm.exception.close_code, 4403)
        srv.thread.join(5)
        self.assertIsNone(srv.error)
        req = srv.request.decode()
        self.assertIn("Authorization: Bearer " + CRED, req)
        self.assertTrue(req.startswith("GET /api/remote-link/ws HTTP/1.1\r\n"), "credential not in the URL")
        self.assertEqual(got["pong"], (rl.OP_PONG, b"hi"))
        self.assertEqual(got["up"], (rl.OP_BINARY, b"\xfe\x00"))
        self.assertEqual(got["close"][0], rl.OP_CLOSE)

    def test_refused_handshake_reports_status(self):
        srv = FakeServer(lambda c: None, status=401)
        with self.assertRaises(rl.LinkError) as cm:
            rl.WebSocket.connect(cfg(srv.port))
        self.assertEqual(cm.exception.status, 401)

    def test_oversize_message_refused(self):
        srv = FakeServer(lambda c: (c.sendall(server_frame(rl.OP_BINARY, b"\0" * (rl.MAX_MESSAGE + 1))), time.sleep(0.5)))
        ws = rl.WebSocket.connect(cfg(srv.port))
        with self.assertRaises(rl.LinkError) as cm:
            ws.recv_message()
        self.assertEqual(cm.exception.close_code, 1009)
        ws.close()


@unittest.skipUnless(shutil.which("openssl"), "needs the openssl command to make a test certificate")
class Tls(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.dir = tempfile.mkdtemp()
        cls.cert, cls.key = os.path.join(cls.dir, "c.pem"), os.path.join(cls.dir, "k.pem")
        subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", cls.key, "-out", cls.cert,
                        "-days", "1", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"],
                       check=True, capture_output=True)
        with open(cls.cert) as f:
            der = ssl.PEM_cert_to_DER_cert(f.read())
        cls.pin = hashlib.sha256(der).hexdigest()

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.dir, ignore_errors=True)

    def server_ctx(self):
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(self.cert, self.key)
        return ctx

    def test_pin_match_connects(self):
        srv = FakeServer(lambda c: None, tls=self.server_ctx())
        ws = rl.WebSocket.connect(cfg(srv.port, "https", pinSha256=self.pin))
        ws.close()
        self.assertIn(b"Authorization: Bearer", srv.request)

    def test_ca_file_connects(self):
        srv = FakeServer(lambda c: None, tls=self.server_ctx())
        rl.WebSocket.connect(cfg(srv.port, "https", caFile=self.cert)).close()

    def test_wrong_pin_sends_nothing(self):
        srv = FakeServer(lambda c: None, tls=self.server_ctx())
        with self.assertRaises(rl.LinkError):
            rl.WebSocket.connect(cfg(srv.port, "https", pinSha256="00" * 32))
        srv.thread.join(5)
        self.assertEqual(srv.request, b"", "no request (and no credential) before the pin check")

    def test_untrusted_certificate_refused(self):
        srv = FakeServer(lambda c: None, tls=self.server_ctx())
        with self.assertRaises(ssl.SSLError):
            rl.WebSocket.connect(cfg(srv.port, "https"))
        srv.thread.join(5)
        self.assertEqual(srv.request, b"")


class CredentialFileAndQueue(unittest.TestCase):
    def test_file_is_private_and_permissive_files_are_refused(self):
        d = tempfile.mkdtemp()
        try:
            p = os.path.join(d, "cred.json")
            rl.write_private_json(p, {"server": "https://gcs.example.com", "credential": CRED})
            if os.name == "posix":
                self.assertEqual(os.stat(p).st_mode & 0o777, 0o600)
                os.chmod(p, 0o644)
                with self.assertRaises(rl.LinkError):
                    rl.read_credential_file(p)
                os.chmod(p, 0o600)
            self.assertEqual(rl.read_credential_file(p)["credential"], CRED)
            rl.write_private_json(p, {"server": "http://10.1.1.1", "credential": CRED})
            with self.assertRaises(ValueError):
                rl.read_credential_file(p)
        finally:
            shutil.rmtree(d)

    def test_queue_drops_oldest(self):
        q = rl.BoundedQueue(limit=10)
        for i in range(5):
            q.put(bytes([i]) * 4)
        self.assertEqual(q.take_all(), [b"\x03" * 4, b"\x04" * 4])
        self.assertEqual(q.dropped, 12)

    def test_fc_data_is_dropped_while_the_link_is_down(self):
        class FakeFc:
            url, conn = "fake", object()

            def read(self):
                time.sleep(0.01)
                return b"\xfd\x00"

            def close(self):
                pass

        relay = rl.Relay("/nonexistent", FakeFc())
        t = threading.Thread(target=relay.fc_loop, daemon=True)
        t.start()
        time.sleep(0.2)
        self.assertEqual(relay.up.take_all(), [], "nothing queued while down")
        self.assertGreater(relay.stats["fc_bytes_dropped_no_link"], 0)
        relay.link_up.set()
        time.sleep(0.1)
        self.assertGreater(len(relay.up.take_all()), 0)
        relay.stop.set()
        t.join(2)


def ws_accept(conn):
    """Server side of one WebSocket handshake; returns the request bytes."""
    req = b""
    while b"\r\n\r\n" not in req:
        chunk = conn.recv(4096)
        if not chunk:
            raise EOFError
        req += chunk
    key = [l.split(b":", 1)[1].strip() for l in req.split(b"\r\n") if l.lower().startswith(b"sec-websocket-key:")][0]
    accept = base64.b64encode(hashlib.sha1(key + GUID).digest())
    conn.sendall(b"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + b"\r\n\r\n")
    return req


class AutoRotation(unittest.TestCase):
    """REMOTE-LINK-POLICY shortCodes: `run` rotates when the server says so, then reconnects."""

    class IdleFc:
        url, conn = "fake", object()

        def read(self):
            time.sleep(0.02)
            return b""

        def write(self, data):
            pass

        def close(self):
            pass

    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.dir)
        self.listener = socket.socket()
        self.listener.bind(("127.0.0.1", 0))
        self.listener.listen(4)
        self.addCleanup(self.listener.close)
        self.port = self.listener.getsockname()[1]
        self.cred_file = os.path.join(self.dir, "cred.json")
        rl.write_private_json(self.cred_file, cfg(self.port, deviceId="0123456789abcdef"))

    def test_rotate_notice_rotates_then_reconnects_with_the_new_credential(self):
        new_cred = "mrl1_0123456789abcdef_" + "B" * 43
        requests, events = [], []
        relay = rl.Relay(self.cred_file, self.IdleFc(), idle_timeout=30)

        def fake_rotator(path):
            events.append(("rotate", time.monotonic()))
            data = rl.read_credential_file(path)
            data["credential"] = new_cred
            rl.write_private_json(path, data)

        relay.rotator = fake_rotator

        def serve():
            try:
                c1, _ = self.listener.accept()
                c1.settimeout(5)
                requests.append(ws_accept(c1))
                c1.sendall(server_frame(rl.OP_TEXT, json.dumps({"type": "rotate_required", "reason": "old"}).encode()))
                events.append(("closed-1", read_client_frame(c1)[0]))
                c1.close()
                c2, _ = self.listener.accept()
                c2.settimeout(5)
                requests.append(ws_accept(c2))
                events.append(("connected-2", time.monotonic()))
                relay.stop.set()
                c2.sendall(server_frame(rl.OP_CLOSE, struct.pack("!H", 1001)))
                time.sleep(0.2)
                c2.close()
            except Exception as e:  # seen by the assertions below
                events.append(("error", repr(e)))

        t = threading.Thread(target=serve, daemon=True)
        t.start()
        runner = threading.Thread(target=relay.run, daemon=True)
        runner.start()
        t.join(10)
        relay.stop.set()
        runner.join(5)
        self.assertNotIn("error", [e[0] for e in events], events)
        self.assertEqual(len(requests), 2)
        self.assertIn(b"Authorization: Bearer " + CRED.encode(), requests[0])
        self.assertIn(b"Authorization: Bearer " + new_cred.encode(), requests[1], "reconnected with the rotated credential")
        self.assertEqual([e for e in events if e[0] == "closed-1"], [("closed-1", rl.OP_CLOSE)])
        rot = [e[1] for e in events if e[0] == "rotate"]
        self.assertEqual(len(rot), 1)
        reconnected = [e[1] for e in events if e[0] == "connected-2"][0]
        self.assertLess(reconnected - rot[0], 2.0, "reconnects at once, without the error backoff")
        self.assertEqual(relay.stats["rotations"], 1)
        if os.name == "posix":
            self.assertEqual(os.stat(self.cred_file).st_mode & 0o777, 0o600)

    def test_other_text_messages_are_ignored_and_a_failed_rotation_is_not_fatal(self):
        relay = rl.Relay(self.cred_file, self.IdleFc())
        self.assertIsNone(rl.parse_notice(b"not json"))
        self.assertIsNone(rl.parse_notice(b"[1]"))
        self.assertEqual(rl.parse_notice(b'{"type": "x"}'), {"type": "x"})

        def broken(_path):
            raise rl.LinkError("rotation refused (401): Invalid device credential", status=401)

        relay.rotator = broken
        self.assertFalse(relay.rotate_now())
        self.assertEqual(relay.stats["rotations"], 0)

    def test_rotate_credential_posts_with_the_old_credential_and_saves_the_new_one_privately(self):
        new_cred = "mrl1_0123456789abcdef_" + "C" * 43
        seen = {}

        def serve():
            c, _ = self.listener.accept()
            c.settimeout(5)
            req = b""
            while b"\r\n\r\n" not in req:
                req += c.recv(4096)
            head, body = req.split(b"\r\n\r\n", 1)
            n = int([l.split(b":", 1)[1] for l in head.split(b"\r\n") if l.lower().startswith(b"content-length:")][0])
            while len(body) < n:
                body += c.recv(4096)
            seen["head"] = head
            out = json.dumps({"success": True, "deviceId": "0123456789abcdef", "credential": new_cred}).encode()
            c.sendall(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: %d\r\nConnection: close\r\n\r\n" % len(out) + out)
            c.close()

        t = threading.Thread(target=serve, daemon=True)
        t.start()
        rl.rotate_credential(self.cred_file)
        t.join(5)
        self.assertTrue(seen["head"].startswith(b"POST /api/remote-link/device/rotate HTTP/1.1"))
        self.assertIn(b"Authorization: Bearer " + CRED.encode(), seen["head"])
        saved = rl.read_credential_file(self.cred_file)
        self.assertEqual(saved["credential"], new_cred)
        self.assertIn("rotatedAt", saved)


if __name__ == "__main__":
    unittest.main()
