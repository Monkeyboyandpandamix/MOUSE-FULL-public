"""Small authenticated HTTPS control port for the onboard (companion) follow daemon.

  GET  /status            -> current status JSON
  POST /start   {config}  -> start a follow session (validated like the CLI)
  POST /stop              -> stop following (the vehicle holds position)
  POST /select  {"trackId": n} | {"x": 0..1, "y": 0..1}

Transport: TLS only (minimum TLS 1.2, Python stdlib `ssl`). The certificate
and key are either supplied (--tls-cert/--tls-key) or generated on first run
with the `openssl` command (self-signed, ECDSA P-256, key file 0600 in a 0700
directory). The ground server pins the certificate by its SHA-256 fingerprint
(MOUSE_FOLLOW_COMPANION_CERT_SHA256) or trusts it through a CA file
(MOUSE_FOLLOW_COMPANION_CA); the daemon prints the fingerprint, never the key
or the token. A plain-HTTP request to the port fails the TLS handshake and
never reaches the handler.

Every request needs `Authorization: Bearer <token>`; the token comes from
MOUSE_FOLLOW_TOKEN (at least 24 characters) and is compared in constant time.
Bodies are capped at 16 KiB. The daemon refuses to start without a token, and
binds to 127.0.0.1 unless told otherwise (put it behind the vehicle's private
network or a VPN, never a public address).
"""
from __future__ import annotations

import hashlib
import hmac
import ipaddress
import json
import os
import re
import shutil
import socket
import ssl
import stat
import subprocess
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Callable, List, Optional, Tuple

MAX_BODY = 16 * 1024
MIN_TOKEN_LEN = 24
REQUEST_TIMEOUT_S = 10.0
CERT_NAME = "follow-cert.pem"
KEY_NAME = "follow-key.pem"
_SAN_RE = re.compile(r"^[A-Za-z0-9.\-:]{1,253}$")


class ControlPortError(RuntimeError):
    pass


def check_token(token: Optional[str]) -> str:
    if not token or len(token) < MIN_TOKEN_LEN:
        raise ControlPortError(f"MOUSE_FOLLOW_TOKEN must be set to at least {MIN_TOKEN_LEN} characters")
    return token


def authorized(header: Optional[str], token: str) -> bool:
    if not header or not header.startswith("Bearer "):
        return False
    return hmac.compare_digest(header[7:].strip().encode(), token.encode())


# ------------------------------------------------------------------- TLS

def cert_fingerprint(cert_path: str) -> str:
    """SHA-256 of the certificate (DER), as AA:BB:..., the form Node and openssl print."""
    with open(cert_path, "r", encoding="ascii") as f:
        pem = f.read()
    m = re.search(r"-----BEGIN CERTIFICATE-----.+?-----END CERTIFICATE-----", pem, re.S)
    if not m:
        raise ControlPortError(f"no certificate in {cert_path}")
    digest = hashlib.sha256(ssl.PEM_cert_to_DER_cert(m.group(0))).hexdigest().upper()
    return ":".join(digest[i:i + 2] for i in range(0, 64, 2))


def check_key_file(key_path: str) -> None:
    """The private key must be a regular file readable by its owner only."""
    try:
        st = os.stat(key_path)
    except OSError as e:
        raise ControlPortError(f"TLS key not readable: {key_path}") from e
    if not stat.S_ISREG(st.st_mode):
        raise ControlPortError(f"TLS key is not a regular file: {key_path}")
    if os.name == "posix" and st.st_mode & 0o077:
        raise ControlPortError(f"TLS key {key_path} is accessible by group/others; chmod 600 it")


def _san_list(host: str, extra: str) -> List[str]:
    names = ["IP:127.0.0.1", "IP:::1", "DNS:localhost"]
    cands = [host] + [x.strip() for x in (extra or "").split(",") if x.strip()]
    for n in cands:
        n = n.strip("[]")
        if not n or n in ("0.0.0.0", "::"):
            continue
        if not _SAN_RE.match(n):
            raise ControlPortError(f"invalid certificate name: {n!r}")
        try:
            ipaddress.ip_address(n)
            item = f"IP:{n}"
        except ValueError:
            item = f"DNS:{n}"
        if item not in names:
            names.append(item)
    return names


def generate_self_signed(tls_dir: str, host: str, extra_san: str = "", days: int = 825) -> Tuple[str, str]:
    """Create a self-signed certificate and key in tls_dir with the openssl
    command (Python's stdlib cannot create certificates and `cryptography` is
    not a dependency of this project). Fails clearly when openssl is missing."""
    exe = shutil.which("openssl")
    if not exe:
        raise ControlPortError(
            "cannot create the TLS certificate: the openssl command was not found "
            "(install openssl, or pass --tls-cert and --tls-key)")
    os.makedirs(tls_dir, mode=0o700, exist_ok=True)
    os.chmod(tls_dir, 0o700)
    cert_path, key_path = os.path.join(tls_dir, CERT_NAME), os.path.join(tls_dir, KEY_NAME)
    fd, tmp_key = tempfile.mkstemp(prefix=".key-", dir=tls_dir)  # created 0600
    os.close(fd)
    tmp_cert = tmp_key + ".crt"
    try:
        cmd = [exe, "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes",
               "-keyout", tmp_key, "-out", tmp_cert, "-days", str(int(days)), "-subj", "/CN=mouse-follow",
               "-addext", "subjectAltName=" + ",".join(_san_list(host, extra_san))]
        r = subprocess.run(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
                           timeout=60, check=False)
        if r.returncode != 0:
            lines = (r.stderr or b"").decode(errors="replace").strip().splitlines()
            raise ControlPortError("openssl failed to create the certificate" + (f": {lines[-1][:200]}" if lines else ""))
        os.chmod(tmp_key, 0o600)
        os.replace(tmp_key, key_path)
        os.replace(tmp_cert, cert_path)
        os.chmod(cert_path, 0o644)
    finally:
        for f in (tmp_key, tmp_cert):
            if os.path.exists(f):
                os.unlink(f)
    return cert_path, key_path


def tls_material(args, host: str) -> Tuple[str, str, str]:
    """(cert path, key path, fingerprint) from --tls-cert/--tls-key, or the
    certificate in --tls-dir, created on first run."""
    cert, key = getattr(args, "tls_cert", None), getattr(args, "tls_key", None)
    if bool(cert) != bool(key):
        raise ControlPortError("--tls-cert and --tls-key must be given together")
    if not cert:
        tls_dir = getattr(args, "tls_dir", None) or os.path.join(os.path.expanduser("~"), ".mouse-follow", "tls")
        cert, key = os.path.join(tls_dir, CERT_NAME), os.path.join(tls_dir, KEY_NAME)
        if not (os.path.exists(cert) and os.path.exists(key)):
            cert, key = generate_self_signed(tls_dir, host, getattr(args, "tls_san", "") or "")
    check_key_file(key)
    return cert, key, cert_fingerprint(cert)


def server_context(cert_path: str, key_path: str) -> ssl.SSLContext:
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.minimum_version = ssl.TLSVersion.TLSv1_2
    ctx.options |= getattr(ssl, "OP_NO_COMPRESSION", 0)
    try:
        ctx.load_cert_chain(cert_path, key_path)
    except (OSError, ssl.SSLError) as e:
        raise ControlPortError(f"cannot load the TLS certificate/key: {type(e).__name__}") from e
    return ctx


# ---------------------------------------------------------------- server

class _TLSServer(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, addr, handler, ctx: ssl.SSLContext):
        if ":" in addr[0]:
            self.address_family = socket.AF_INET6
        self.tls_context = ctx
        super().__init__(addr, handler)

    def get_request(self):
        # Every accepted connection is wrapped in TLS; the handshake runs in the
        # request thread (Handler.setup, with a timeout), so a slow or plain-TCP
        # client cannot block accept().
        sock, addr = self.socket.accept()
        return self.tls_context.wrap_socket(sock, server_side=True, do_handshake_on_connect=False), addr

    def handle_error(self, request, client_address):  # TLS failures from bad clients: quiet
        return


def make_server(host: str, port: int, token: str, handle: Callable[[str, str, dict], tuple],
                tls: ssl.SSLContext) -> ThreadingHTTPServer:
    """handle(method, path, body) -> (status, payload). TLS is required."""
    check_token(token)
    if not isinstance(tls, ssl.SSLContext):
        raise ControlPortError("the control port only serves HTTPS: an ssl.SSLContext is required")
    if tls.minimum_version < ssl.TLSVersion.TLSv1_2:
        raise ControlPortError("the control port needs TLS 1.2 or newer")

    class Handler(BaseHTTPRequestHandler):
        server_version = "mouse-follow"
        sys_version = ""
        timeout = REQUEST_TIMEOUT_S

        def setup(self):
            self.request.settimeout(REQUEST_TIMEOUT_S)
            self.request.do_handshake()  # raises on plain HTTP / bad clients -> connection dropped
            super().setup()

        def log_message(self, fmt, *args):  # quiet; status goes to stdout as JSON
            return

        def _reply(self, status: int, payload: dict):
            data = json.dumps(payload).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(data)

        def _dispatch(self, method: str):
            if not authorized(self.headers.get("Authorization"), token):
                return self._reply(401, {"success": False, "error": "unauthorized"})
            body = {}
            if method == "POST":
                try:
                    n = int(self.headers.get("Content-Length") or 0)
                except ValueError:
                    return self._reply(400, {"success": False, "error": "bad length"})
                if n < 0 or n > MAX_BODY:
                    return self._reply(413, {"success": False, "error": "body too large"})
                raw = self.rfile.read(n) if n else b"{}"
                try:
                    body = json.loads(raw or b"{}")
                except ValueError:
                    return self._reply(400, {"success": False, "error": "invalid JSON"})
                if not isinstance(body, dict):
                    return self._reply(400, {"success": False, "error": "body must be an object"})
            try:
                status, payload = handle(method, self.path.split("?")[0], body)
            except ValueError as e:
                status, payload = 400, {"success": False, "error": str(e)}
            except Exception as e:  # noqa: BLE001 - never take the daemon down on one request
                status, payload = 500, {"success": False, "error": f"{type(e).__name__}"}
            self._reply(status, payload)

        def do_GET(self):  # noqa: N802
            self._dispatch("GET")

        def do_POST(self):  # noqa: N802
            self._dispatch("POST")

    return _TLSServer((host, port), Handler, tls)


def serve_in_thread(srv: ThreadingHTTPServer) -> threading.Thread:
    th = threading.Thread(target=srv.serve_forever, name="control-port", daemon=True)
    th.start()
    return th
