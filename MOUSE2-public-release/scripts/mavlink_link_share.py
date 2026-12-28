#!/usr/bin/env python3
"""Share one exclusive MAVLink link (serial port, TCP/UDP listener) with several local programs.

A serial port, or a link that accepts one client, can be opened by one process
at a time. The ground station runs several (telemetry stream, commands, manual
control, mission transfer), so before this each manual-control input had to
open the link, send and close it again, and stick input arrived in bursts
(RI-S5b). This process owns the link and serves it on 127.0.0.1:<port> to any
number of TCP clients, like mavlink-router:

* every whole frame from the vehicle goes to every client;
* every whole frame from a client goes to the vehicle; frames from two clients
  never interleave, because each client's byte stream is cut into frames first;
* frames pass through unchanged, signature included, so MAVLink2 signing still
  works end to end between each client and the vehicle;
* a client whose socket is backed up loses whole frames instead of slowing the
  others; nothing is queued for the vehicle.

stdout: JSON lines: {"type":"ready","port":N}, {"type":"status",...} every 2 s,
{"type":"error",...} before exiting non-zero (the server restarts it).
"""
import argparse
import json
import selectors
import socket
import sys
import threading
import time
from collections import deque

V1_STX, V2_STX = 0xFE, 0xFD
V1_HEADER, V2_HEADER, CRC_LEN, SIG_LEN = 6, 10, 2, 13
IFLAG_SIGNED = 0x01
CLIENT_BUFFER_LIMIT = 256 * 1024
MAX_CLIENTS = 16


def emit(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()


def frame_length(buf, off):
    """Length of the frame at buf[off]; 0 if not a frame start; -1 if more bytes are needed."""
    stx = buf[off]
    if stx not in (V1_STX, V2_STX):
        return 0
    if len(buf) - off < 3:
        return -1
    ln = buf[off + 1]
    if stx == V1_STX:
        return V1_HEADER + ln + CRC_LEN
    incompat = buf[off + 2]
    if incompat & ~IFLAG_SIGNED:
        return 0
    return V2_HEADER + ln + CRC_LEN + (SIG_LEN if incompat & IFLAG_SIGNED else 0)


class Framer:
    """Cuts a byte stream into whole MAVLink v1/v2 frames (same rules as server/remoteLink/mavlinkFramer.ts)."""

    def __init__(self):
        self.pending = b""
        self.skipped = 0

    def push(self, chunk):
        buf = self.pending + chunk if self.pending else bytes(chunk)
        out, off = [], 0
        while off < len(buf):
            n = frame_length(buf, off)
            if n == 0:
                nxt = off + 1
                while nxt < len(buf) and buf[nxt] not in (V1_STX, V2_STX):
                    nxt += 1
                self.skipped += nxt - off
                off = nxt
                continue
            if n < 0 or len(buf) - off < n:
                break
            out.append(buf[off:off + n])
            off += n
        self.pending = buf[off:]
        return out


class Client:
    def __init__(self, sock):
        self.sock = sock
        self.framer = Framer()
        self.out = deque()
        self.out_bytes = 0
        self.dropped = 0


class LinkShare:
    def __init__(self, vehicle, listen_host="127.0.0.1", listen_port=0, buffer_limit=CLIENT_BUFFER_LIMIT):
        """vehicle: object with recv(n) -> bytes (b'' when nothing) and write(bytes)."""
        self.vehicle = vehicle
        self.buffer_limit = buffer_limit
        self.lock = threading.Lock()  # clients and their queues
        self.write_lock = threading.Lock()  # the vehicle link
        self.clients = {}
        self.sel = selectors.DefaultSelector()
        self.server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.server.bind((listen_host, listen_port))
        self.server.listen(MAX_CLIENTS)
        self.server.setblocking(False)
        self.port = self.server.getsockname()[1]
        self.sel.register(self.server, selectors.EVENT_READ, None)
        self.stop = threading.Event()
        self.error = None
        self.frames_up = self.frames_down = 0
        self.last_vehicle_rx = None
        self.vehicle_framer = Framer()
        self.wake_r, self.wake_w = socket.socketpair()
        self.wake_r.setblocking(False)
        self.sel.register(self.wake_r, selectors.EVENT_READ, "wake")

    # vehicle -> clients (reader thread)
    def _vehicle_loop(self):
        try:
            while not self.stop.is_set():
                data = self.vehicle.recv(4096)
                if not data:
                    time.sleep(0.002)
                    continue
                self.last_vehicle_rx = time.time()
                frames = self.vehicle_framer.push(data)
                if frames:
                    self.fan_out(frames)
        except Exception as e:  # link gone: the server restarts this process
            self.error = f"vehicle link error: {e}"
            self.stop.set()
            self._wake()

    def fan_out(self, frames):
        self.frames_down += len(frames)
        with self.lock:
            for c in self.clients.values():
                for f in frames:
                    if c.out_bytes + len(f) > self.buffer_limit:
                        c.dropped += 1
                        continue
                    c.out.append(f)
                    c.out_bytes += len(f)
        self._wake()

    def _wake(self):
        try:
            self.wake_w.send(b"\0")
        except OSError:
            pass

    def to_vehicle(self, frames):
        payload = b"".join(frames)
        with self.write_lock:
            self.vehicle.write(payload)
        self.frames_up += len(frames)

    def _accept(self):
        try:
            sock, _ = self.server.accept()
        except BlockingIOError:
            return
        with self.lock:
            if len(self.clients) >= MAX_CLIENTS:
                sock.close()
                return
            sock.setblocking(False)
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            self.clients[sock.fileno()] = Client(sock)
        self.sel.register(sock, selectors.EVENT_READ, "client")

    def _drop(self, c):
        with self.lock:
            self.clients.pop(c.sock.fileno(), None)
        try:
            self.sel.unregister(c.sock)
        except (KeyError, ValueError):
            pass
        c.sock.close()

    def _read_client(self, c):
        try:
            data = c.sock.recv(65536)
        except (BlockingIOError, InterruptedError):
            return
        except OSError:
            data = b""
        if not data:
            self._drop(c)
            return
        frames = c.framer.push(data)
        if frames:
            self.to_vehicle(frames)

    def _flush(self):
        with self.lock:
            clients = list(self.clients.values())
        for c in clients:
            while True:
                with self.lock:
                    if not c.out:
                        break
                    f = c.out[0]
                try:
                    sent = c.sock.send(f)
                except (BlockingIOError, InterruptedError):
                    break
                except OSError:
                    self._drop(c)
                    break
                with self.lock:
                    if sent == len(f):
                        c.out.popleft()
                        c.out_bytes -= len(f)
                    else:  # keep the rest of this frame first in line
                        c.out[0] = f[sent:]
                        c.out_bytes -= sent
                if sent < len(f):
                    break

    def status(self):
        with self.lock:
            clients = len(self.clients)
            dropped = sum(c.dropped for c in self.clients.values())
        ago = None if self.last_vehicle_rx is None else round(time.time() - self.last_vehicle_rx, 2)
        return {"type": "status", "port": self.port, "clients": clients, "framesUp": self.frames_up,
                "framesDown": self.frames_down, "droppedToClients": dropped, "vehicleRxAgoS": ago}

    def serve(self, status_every=2.0, on_status=emit):
        threading.Thread(target=self._vehicle_loop, daemon=True).start()
        next_status = time.time() + status_every
        while not self.stop.is_set():
            for key, _ in self.sel.select(timeout=0.05):
                if key.data is None:
                    self._accept()
                elif key.data == "wake":
                    try:
                        while self.wake_r.recv(4096):
                            pass
                    except (BlockingIOError, InterruptedError):
                        pass
                else:
                    with self.lock:
                        c = self.clients.get(key.fileobj.fileno())
                    if c:
                        self._read_client(c)
            self._flush()
            if time.time() >= next_status:
                next_status = time.time() + status_every
                on_status(self.status())
        self.close()

    def close(self):
        self.stop.set()
        with self.lock:
            clients = list(self.clients.values())
        for c in clients:
            self._drop(c)
        try:
            self.sel.unregister(self.server)
        except (KeyError, ValueError):
            pass
        self.server.close()


class MavutilLink:
    """Raw bytes over a pymavlink connection (serial, tcp, tcpin, udpin...)."""

    def __init__(self, conn):
        from pymavlink import mavutil
        from mavlink_common import parse_connection
        self.m = mavutil.mavlink_connection(parse_connection(conn), autoreconnect=False)
        if isinstance(self.m, mavutil.mavserial):
            self.m.port.timeout = 0.05  # short blocking reads; network links are already non-blocking

    def recv(self, n):
        data = self.m.recv(n)
        return data if isinstance(data, (bytes, bytearray)) else (data.encode("latin-1") if data else b"")

    def write(self, buf):
        self.m.write(buf)


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--connection", required=True, help="the exclusive link (serial device, tcp:, tcpin:, udpin:)")
    p.add_argument("--listen-port", type=int, required=True)
    args = p.parse_args()
    if not 1024 <= args.listen_port <= 65535:
        emit({"type": "error", "error": "listen port must be 1024-65535"})
        sys.exit(2)
    try:
        vehicle = MavutilLink(args.connection)
        share = LinkShare(vehicle, "127.0.0.1", args.listen_port)
    except Exception as e:
        emit({"type": "error", "error": str(e)})
        sys.exit(1)
    emit({"type": "ready", "port": share.port})
    try:
        share.serve()
    except KeyboardInterrupt:
        share.close()
    if share.error:
        emit({"type": "error", "error": share.error})
        sys.exit(1)


if __name__ == "__main__":
    main()
