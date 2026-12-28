#!/usr/bin/env python3
"""M.O.U.S.E. remote link: an outbound MAVLink relay from a drone's companion computer
(REMOTE-LINK-1, docs/REMOTE_LINK.md).

The companion opens a TLS WebSocket *to* the ground-station server, so the drone
can sit behind NAT (cellular, CGNAT) with no inbound port. MAVLink is relayed
unchanged both ways between the flight controller (serial, UDP or TCP) and the
server; the server exposes it to its bridges as tcp:127.0.0.1:<port>.

    # once: exchange the one-time code an admin created (Settings > Network > Remote link)
    remote_link.py enroll --server https://gcs.example.com --credential-file /etc/mouse/remote-link.json
    # always (systemd): relay
    remote_link.py run --credential-file /etc/mouse/remote-link.json --fc /dev/ttyAMA0 --baud 921600
    # periodically: new credential (the old one works until the new one is first used)
    remote_link.py rotate --credential-file /etc/mouse/remote-link.json

`run` also rotates by itself when the server asks (a "rotate_required" text
message: the server's policy wants credentials rotated every 30 days), then
reconnects with the new credential.

Security: TLS is required unless the server is on this machine; the server is
checked against the system CAs, a CA file (--ca-file), or a SHA-256 pin of its
certificate (--pin-sha256), and the pin is checked before anything is sent. The
credential travels only in the Authorization header and is never logged; the
credential file must be private (0600). Nothing is queued across an outage, and
this program never sends MAVLink of its own: if the link drops, the ground
station's heartbeats stop reaching the vehicle and its lost-link failsafe acts.

Standard library only, plus pymavlink for the flight-controller side.
"""
import argparse
import base64
import collections
import getpass
import hashlib
import hmac
import http.client
import ipaddress
import json
import logging
import os
import random
import select
import socket
import ssl
import stat
import struct
import sys
import threading
import time
import urllib.parse

LOG = logging.getLogger("remote_link")
WS_GUID = b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
MAX_MESSAGE = 64 * 1024          # same limit as the server
MAX_HANDSHAKE = 16 * 1024
DEFAULT_WS_PATH = "/api/remote-link/ws"
USER_AGENT = "mouse-remote-link/1"

OP_CONT, OP_TEXT, OP_BINARY, OP_CLOSE, OP_PING, OP_PONG = 0x0, 0x1, 0x2, 0x8, 0x9, 0xA


class LinkError(Exception):
    """A connection attempt or session failed; `status` is the HTTP status when the server refused."""

    def __init__(self, message, status=None, close_code=None):
        super().__init__(message)
        self.status = status
        self.close_code = close_code


class RotateRequired(LinkError):
    """The server asked this device to rotate its credential (remote-link policy: older than 30 days)."""


# Text message the server sends when the credential must rotate (MAVLink is always binary).
ROTATE_NOTICE_TYPE = "rotate_required"


def parse_notice(payload):
    """The server's JSON control message, or None."""
    try:
        data = json.loads(payload.decode("utf-8"))
    except (ValueError, UnicodeDecodeError):
        return None
    return data if isinstance(data, dict) else None


# -- server address, TLS ------------------------------------------------------------------

def is_loopback_host(host):
    if host == "localhost":
        return True
    try:
        return ipaddress.ip_address(host.strip("[]")).is_loopback
    except ValueError:
        return False


def parse_server(url):
    """(secure, host, port) for an http(s)/ws(s) server URL. Plain text only to this machine."""
    u = urllib.parse.urlsplit(url)
    if u.scheme not in ("https", "wss", "http", "ws") or not u.hostname:
        raise ValueError("server must be an https:// URL")
    if u.username or u.password or u.query:
        raise ValueError("server URL must not contain credentials or a query")
    secure = u.scheme in ("https", "wss")
    if not secure and not is_loopback_host(u.hostname):
        raise ValueError("TLS is required: use https:// (plain http only to this machine)")
    return secure, u.hostname, u.port or (443 if secure else 80)


def normalize_pin(pin):
    if not pin:
        return None
    p = pin.replace(":", "").strip().lower()
    if p.startswith("sha256/") or p.startswith("sha256:"):
        p = p[7:]
    if len(p) != 64 or any(c not in "0123456789abcdef" for c in p):
        raise ValueError("--pin-sha256 must be the 64 hex digits of the certificate's SHA-256")
    return p


def tls_context(ca_file=None, pin=None):
    """System CAs, a CA file, or (pin without CA file) the pin alone."""
    if pin and not ca_file:
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        ctx.check_hostname = False
        ctx.verify_mode = ssl.CERT_NONE  # the certificate is checked against the pin instead
    else:
        ctx = ssl.create_default_context(cafile=ca_file)
    ctx.minimum_version = ssl.TLSVersion.TLSv1_2
    return ctx


def check_pin(sock, pin):
    if not pin:
        return
    der = sock.getpeercert(binary_form=True)
    got = hashlib.sha256(der or b"").hexdigest()
    if not der or not hmac.compare_digest(got.encode(), pin.encode()):
        raise LinkError("server certificate does not match --pin-sha256", status=0)


def open_socket(cfg, timeout=15.0):
    secure, host, port = parse_server(cfg["server"])
    raw = socket.create_connection((host, port), timeout=timeout)
    raw.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
    if not secure:
        return raw
    pin = normalize_pin(cfg.get("pinSha256"))
    ctx = tls_context(cfg.get("caFile"), pin)
    s = None
    try:
        s = ctx.wrap_socket(raw, server_hostname=host)
        check_pin(s, pin)
        return s
    except Exception:
        (s or raw).close()
        raise


# -- credential file ---------------------------------------------------------------------

def write_private_json(path, data):
    """Atomically write `data` to `path`, readable by this user only."""
    d = os.path.dirname(os.path.abspath(path))
    os.makedirs(d, exist_ok=True)
    tmp = os.path.join(d, ".%s.%d.tmp" % (os.path.basename(path), os.getpid()))
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(fd, "w") as f:
            json.dump(data, f, indent=2)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def read_credential_file(path):
    st = os.stat(path)
    if os.name == "posix" and st.st_mode & (stat.S_IRWXG | stat.S_IRWXO):
        raise LinkError("%s must be readable by its owner only (chmod 600)" % path)
    with open(path) as f:
        cfg = json.load(f)
    for k in ("server", "credential"):
        if not cfg.get(k):
            raise LinkError("%s has no %s; enroll again" % (path, k))
    parse_server(cfg["server"])
    return cfg


# -- HTTP (enroll, rotate) ---------------------------------------------------------------

def post_json(cfg, path, body, credential=None, timeout=20.0):
    secure, host, port = parse_server(cfg["server"])
    sock = open_socket(cfg, timeout)
    conn = http.client.HTTPConnection(host, port, timeout=timeout)
    conn.sock = sock  # already connected (and pinned)
    headers = {"Content-Type": "application/json", "User-Agent": USER_AGENT, "Host": host if port in (80, 443) else "%s:%d" % (host, port)}
    if credential:
        headers["Authorization"] = "Bearer " + credential
    try:
        conn.request("POST", path, body=json.dumps(body).encode(), headers=headers)
        res = conn.getresponse()
        raw = res.read(64 * 1024)
        try:
            data = json.loads(raw or b"{}")
        except ValueError:
            data = {}
        return res.status, data
    finally:
        conn.close()


def enroll(args):
    code = os.environ.get("MOUSE_ENROLLMENT_CODE") or (sys.stdin.readline().strip() if args.code_stdin else getpass.getpass("Enrollment code: "))
    cfg = {"server": args.server.rstrip("/"), "caFile": args.ca_file, "pinSha256": normalize_pin(args.pin_sha256)}
    status, data = post_json(cfg, "/api/remote-link/enroll", {"code": code, "deviceName": args.device_name or socket.gethostname()})
    if status != 200 or not data.get("credential"):
        raise LinkError("enrollment refused (%s): %s" % (status, data.get("error", "no reason given")), status=status)
    cfg.update({"deviceId": data["deviceId"], "droneId": data.get("droneId"), "credential": data["credential"],
                "wsPath": data.get("wsPath") or DEFAULT_WS_PATH})
    write_private_json(args.credential_file, cfg)
    LOG.info("enrolled as device %s for drone %s; credential saved to %s", data["deviceId"], data.get("droneId"), args.credential_file)
    return 0


def rotate_credential(credential_file):
    """Get a new credential and save it; the old one works until the new one is first used."""
    cfg = read_credential_file(credential_file)
    status, data = post_json(cfg, "/api/remote-link/device/rotate", {}, credential=cfg["credential"])
    if status != 200 or not data.get("credential"):
        raise LinkError("rotation refused (%s): %s" % (status, data.get("error", "no reason given")), status=status)
    cfg["credential"] = data["credential"]
    cfg["rotatedAt"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    write_private_json(credential_file, cfg)
    LOG.info("credential rotated for device %s (the old one stops working once the new one is used)", cfg.get("deviceId"))


def rotate(args):
    rotate_credential(args.credential_file)
    return 0


# -- WebSocket (RFC 6455, client side) -----------------------------------------------------

class WebSocket:
    """Minimal client: binary messages, ping/pong, close. One thread does all socket I/O."""

    def __init__(self, sock, max_message=MAX_MESSAGE):
        self.sock = sock
        self.max_message = max_message
        self.buf = b""
        self.closed = False

    @classmethod
    def connect(cls, cfg, timeout=15.0):
        secure, host, port = parse_server(cfg["server"])
        sock = open_socket(cfg, timeout)
        try:
            key = base64.b64encode(os.urandom(16))
            hosthdr = host if port in (80, 443) else "%s:%d" % (host, port)
            req = ("GET %s HTTP/1.1\r\nHost: %s\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                   "Sec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\nUser-Agent: %s\r\n"
                   "Authorization: Bearer %s\r\n\r\n") % (cfg.get("wsPath") or DEFAULT_WS_PATH, hosthdr, key.decode(), USER_AGENT, cfg["credential"])
            sock.sendall(req.encode())
            head = b""
            while b"\r\n\r\n" not in head:
                chunk = sock.recv(4096)
                if not chunk:
                    raise LinkError("server closed the connection during the handshake")
                head += chunk
                if len(head) > MAX_HANDSHAKE:
                    raise LinkError("handshake response too large")
            head, rest = head.split(b"\r\n\r\n", 1)
            lines = head.decode("latin-1").split("\r\n")
            parts = lines[0].split(" ", 2)
            status = int(parts[1]) if len(parts) > 1 and parts[1].isdigit() else 0
            if status != 101:
                raise LinkError("server refused the link: HTTP %d" % status, status=status)
            hdrs = {}
            for line in lines[1:]:
                k, _, v = line.partition(":")
                hdrs[k.strip().lower()] = v.strip()
            expect = base64.b64encode(hashlib.sha1(key + WS_GUID).digest()).decode()
            if hdrs.get("sec-websocket-accept") != expect:
                raise LinkError("bad Sec-WebSocket-Accept")
            ws = cls(sock)
            ws.buf = rest
            return ws
        except Exception:
            sock.close()
            raise

    # -- sending
    def send_frame(self, opcode, payload=b""):
        header = bytearray([0x80 | opcode])
        n = len(payload)
        if n < 126:
            header.append(0x80 | n)
        elif n < 65536:
            header.append(0x80 | 126)
            header += struct.pack("!H", n)
        else:
            header.append(0x80 | 127)
            header += struct.pack("!Q", n)
        mask = os.urandom(4)
        header += mask
        self.sock.sendall(bytes(header) + mask_bytes(payload, mask))

    def send_binary(self, data):
        self.send_frame(OP_BINARY, data)

    def close(self, code=1000, reason=b""):
        if self.closed:
            return
        self.closed = True
        try:
            self.send_frame(OP_CLOSE, struct.pack("!H", code) + reason[:120])
        except OSError:
            pass
        try:
            self.sock.close()
        except OSError:
            pass

    # -- receiving
    def readable(self, timeout):
        if self.buf:
            return True
        if isinstance(self.sock, ssl.SSLSocket) and self.sock.pending():
            return True
        r, _, _ = select.select([self.sock], [], [], timeout)
        return bool(r)

    def _fill(self, n):
        while len(self.buf) < n:
            chunk = self.sock.recv(max(4096, n - len(self.buf)))
            if not chunk:
                raise LinkError("server closed the connection")
            self.buf += chunk

    def _take(self, n):
        self._fill(n)
        out, self.buf = self.buf[:n], self.buf[n:]
        return out

    def recv_frame(self):
        """(fin, opcode, payload) of one frame. Server frames must not be masked."""
        b0, b1 = self._take(2)
        if b1 & 0x80:
            raise LinkError("server sent a masked frame")
        if b0 & 0x70:
            raise LinkError("unexpected WebSocket extension bits")
        n = b1 & 0x7F
        if n == 126:
            n = struct.unpack("!H", self._take(2))[0]
        elif n == 127:
            n = struct.unpack("!Q", self._take(8))[0]
        if n > self.max_message:
            raise LinkError("message of %d bytes exceeds the %d byte limit" % (n, self.max_message), close_code=1009)
        return bool(b0 & 0x80), b0 & 0x0F, self._take(n)

    def recv_message(self):
        """Next data message (opcode, payload); answers pings; raises LinkError on close."""
        parts, kind = [], None
        while True:
            fin, op, payload = self.recv_frame()
            if op == OP_PING:
                self.send_frame(OP_PONG, payload[:125])
                return OP_PING, b""
            if op == OP_PONG:
                continue
            if op == OP_CLOSE:
                code = struct.unpack("!H", payload[:2])[0] if len(payload) >= 2 else 1005
                self.close(code if code in (1000, 1001) else 1000)
                raise LinkError("server closed the link (%d %s)" % (code, payload[2:].decode("utf-8", "replace")), close_code=code)
            if op in (OP_TEXT, OP_BINARY):
                kind, parts = op, [payload]
            elif op == OP_CONT and kind is not None:
                parts.append(payload)
            else:
                raise LinkError("unexpected WebSocket opcode %d" % op)
            if sum(len(p) for p in parts) > self.max_message:
                raise LinkError("message exceeds the size limit", close_code=1009)
            if fin:
                return kind, b"".join(parts)


def mask_bytes(data, mask):
    if not data:
        return b""
    # One big-integer XOR over the whole buffer: fast enough for MAVLink rates without numpy.
    m = int.from_bytes((mask * (len(data) // 4 + 1))[:len(data)], "big")
    return (int.from_bytes(data, "big") ^ m).to_bytes(len(data), "big")


# -- flight controller side ---------------------------------------------------------------

class BoundedQueue:
    """Bytes from the FC waiting for the WebSocket: oldest dropped beyond `limit` bytes."""

    def __init__(self, limit=256 * 1024):
        self.limit = limit
        self.items = collections.deque()
        self.size = 0
        self.dropped = 0
        self.lock = threading.Lock()

    def put(self, data):
        with self.lock:
            self.items.append(data)
            self.size += len(data)
            while self.size > self.limit and self.items:
                old = self.items.popleft()
                self.size -= len(old)
                self.dropped += len(old)

    def take_all(self):
        with self.lock:
            out = list(self.items)
            self.items.clear()
            self.size = 0
            return out

    def clear(self):
        self.take_all()


class FlightController:
    """The FC link through pymavlink, used only as a byte pipe (no MAVLink of our own)."""

    def __init__(self, url, baud):
        self.url, self.baud = url, baud
        self.conn = None
        self.lock = threading.Lock()

    def open(self):
        from pymavlink import mavutil
        self.conn = mavutil.mavlink_connection(self.url, baud=self.baud, autoreconnect=True)

    def read(self, timeout=0.2):
        c = self.conn
        if c is None:
            raise OSError("flight controller not open")
        fd = getattr(c, "fd", None)
        if fd is not None:
            select.select([fd], [], [], timeout)
        data = c.recv(4096)
        if not data:
            if fd is None:
                time.sleep(0.005)
            return b""
        return bytes(data) if not isinstance(data, str) else data.encode("latin-1")

    def write(self, data):
        c = self.conn
        if c is not None:
            with self.lock:
                c.write(data)

    def close(self):
        if self.conn is not None:
            try:
                self.conn.close()
            except Exception:
                pass
            self.conn = None


# -- relay ----------------------------------------------------------------------------------

class Relay:
    def __init__(self, credential_file, fc, idle_timeout=30.0, queue_limit=256 * 1024):
        self.credential_file = credential_file
        self.fc = fc
        self.idle_timeout = idle_timeout
        self.up = BoundedQueue(queue_limit)
        self.link_up = threading.Event()
        self.stop = threading.Event()
        self.wake_r, self.wake_w = socket.socketpair()
        self.wake_r.setblocking(False)
        self.wake_w.setblocking(False)
        self.stats = collections.Counter()
        self.rotator = rotate_credential  # test seam
        self.last_fast_reconnect = -1e9

    # FC -> queue (thread)
    def fc_loop(self):
        backoff = 1.0
        while not self.stop.is_set():
            try:
                if self.fc.conn is None:
                    self.fc.open()
                    LOG.info("flight controller link open: %s", self.fc.url)
                    backoff = 1.0
                data = self.fc.read()
                if data:
                    self.stats["fc_bytes"] += len(data)
                    if self.link_up.is_set():
                        self.up.put(data)
                        try:
                            self.wake_w.send(b"\0")
                        except OSError:
                            pass
                    else:
                        self.stats["fc_bytes_dropped_no_link"] += len(data)
            except Exception as e:  # serial unplugged, UDP error...
                LOG.warning("flight controller link: %s; reopening in %.0f s", e, backoff)
                self.fc.close()
                self.stop.wait(backoff)
                backoff = min(backoff * 2, 30.0)

    def session(self, cfg):
        """One WebSocket session; returns when it ends (raises LinkError)."""
        ws = WebSocket.connect(cfg)
        LOG.info("connected to %s as device %s", cfg["server"], cfg.get("deviceId"))
        self.up.clear()  # nothing from before this session is sent
        self.link_up.set()
        last_rx = time.monotonic()
        try:
            ws.sock.settimeout(10.0)  # bounds a stalled send or a half-received frame
            while not self.stop.is_set():
                ready = ws.readable(0) or bool(select.select([ws.sock, self.wake_r], [], [], 1.0)[0])
                try:
                    while self.wake_r.recv(4096):
                        pass
                except (BlockingIOError, OSError):
                    pass
                if ready and ws.readable(0):
                    op, payload = ws.recv_message()
                    last_rx = time.monotonic()
                    if op == OP_BINARY and payload:
                        self.stats["to_fc_bytes"] += len(payload)
                        self.fc.write(payload)
                    elif op == OP_TEXT:
                        notice = parse_notice(payload)
                        if notice and notice.get("type") == ROTATE_NOTICE_TYPE:
                            raise RotateRequired("the server asks for a new credential: %s" % notice.get("reason", "no reason given"))
                for chunk in self.up.take_all():
                    for i in range(0, len(chunk), MAX_MESSAGE):
                        ws.send_binary(chunk[i:i + MAX_MESSAGE])
                    self.stats["to_server_bytes"] += len(chunk)
                if time.monotonic() - last_rx > self.idle_timeout:
                    raise LinkError("no data or ping from the server for %.0f s" % self.idle_timeout)
        except (OSError, ssl.SSLError) as e:
            raise LinkError("link error: %s" % e)
        finally:
            self.link_up.clear()
            self.up.clear()  # never send stale data on the next session
            ws.close(1001 if self.stop.is_set() else 1000)

    def rotate_now(self):
        """Rotate the credential as the server asked; True on success. A failure is retried on the next notice."""
        try:
            self.rotator(self.credential_file)
            self.stats["rotations"] += 1
            return True
        except (LinkError, OSError, ssl.SSLError, ValueError) as e:
            LOG.error("credential rotation failed: %s", e)
            return False

    def run(self):
        threading.Thread(target=self.fc_loop, daemon=True, name="fc").start()
        attempt = 0
        while not self.stop.is_set():
            started = time.monotonic()
            rotated = False
            try:
                cfg = read_credential_file(self.credential_file)  # re-read: picks up a rotation
                self.session(cfg)
            except RotateRequired as e:
                LOG.warning("%s; rotating", e)
                refused = False
                rotated = self.rotate_now()
            except LinkError as e:
                LOG.warning("%s", e)
                refused = e.status in (401, 403) or e.close_code == 4403
            except (OSError, ssl.SSLError, ValueError) as e:
                LOG.warning("cannot reach the server: %s", e)
                refused = False
            if self.stop.is_set():
                break
            if rotated and time.monotonic() - self.last_fast_reconnect > 60:
                # Reconnect at once with the new credential (its first use completes the rotation).
                # At most once a minute, so a server that keeps asking cannot spin this loop.
                self.last_fast_reconnect = time.monotonic()
                attempt = 0
                continue
            attempt = 0 if time.monotonic() - started > 30 else attempt + 1
            cap = 600.0 if refused else 60.0
            delay = random.uniform(0.5, 1.0) * min(cap, 2 ** min(attempt, 10))
            if refused:
                LOG.error("the server refused this device's credential (revoked, or expired without a rotation: re-enroll); retrying in %.0f s", delay)
            LOG.info("reconnecting in %.1f s (dropped %d bytes while the link was down)", delay, self.stats["fc_bytes_dropped_no_link"])
            self.stop.wait(delay)
        self.fc.close()


def run(args):
    read_credential_file(args.credential_file)  # fail fast
    relay = Relay(args.credential_file, FlightController(args.fc, args.baud), idle_timeout=args.idle_timeout)
    import signal
    for sig in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, lambda *_: relay.stop.set())
    relay.run()
    return 0


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    p.add_argument("-v", "--verbose", action="store_true")
    sub = p.add_subparsers(dest="cmd", required=True)
    e = sub.add_parser("enroll", help="exchange a one-time enrollment code for a device credential")
    e.add_argument("--server", required=True, help="https://host[:port] of the M.O.U.S.E. server")
    e.add_argument("--credential-file", required=True)
    e.add_argument("--ca-file", help="CA certificate (PEM) to trust instead of the system CAs")
    e.add_argument("--pin-sha256", help="SHA-256 of the server certificate (DER), hex")
    e.add_argument("--device-name")
    e.add_argument("--code-stdin", action="store_true", help="read the code from stdin (else MOUSE_ENROLLMENT_CODE or a prompt)")
    r = sub.add_parser("run", help="relay MAVLink between the flight controller and the server")
    r.add_argument("--credential-file", required=True)
    r.add_argument("--fc", required=True, help="pymavlink connection: /dev/ttyAMA0, udpin:0.0.0.0:14550, tcp:127.0.0.1:5760")
    r.add_argument("--baud", type=int, default=115200)
    r.add_argument("--idle-timeout", type=float, default=30.0, help="seconds without a ping from the server before reconnecting")
    o = sub.add_parser("rotate", help="replace this device's credential")
    o.add_argument("--credential-file", required=True)
    args = p.parse_args(argv)
    logging.basicConfig(level=logging.DEBUG if args.verbose else logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    try:
        return {"enroll": enroll, "run": run, "rotate": rotate}[args.cmd](args)
    except (LinkError, ValueError, OSError) as e:
        LOG.error("%s", e)
        return 3 if isinstance(e, LinkError) and e.status in (401, 403) else 1


if __name__ == "__main__":
    sys.exit(main())
