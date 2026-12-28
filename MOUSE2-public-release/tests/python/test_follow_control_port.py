"""Authenticated HTTPS control port of the onboard follow daemon (scripts/companion/follow/control_port.py).

Uses a certificate the daemon code generates itself (openssl) in a temporary
directory; the token is random per run and never printed.
"""
import argparse
import http.client
import json
import os
import pathlib
import secrets
import shutil
import socket
import ssl
import stat
import subprocess
import sys
import tempfile
import unittest
import urllib.error
import urllib.request
import warnings
from unittest import mock

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2] / "scripts" / "companion"))

from follow import control_port  # noqa: E402
from follow.control_port import (ControlPortError, MAX_BODY, authorized, cert_fingerprint, check_key_file,  # noqa: E402
                                 check_token, make_server, serve_in_thread, server_context, tls_material)

HAVE_OPENSSL = shutil.which("openssl") is not None


def tls_args(tls_dir, **kw):
    return argparse.Namespace(tls_dir=tls_dir, tls_cert=kw.get("cert"), tls_key=kw.get("key"), tls_san=kw.get("san", ""))


@unittest.skipUnless(HAVE_OPENSSL, "openssl command not installed")
class ControlPortTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="follow-tls-test-")
        cls.tls_dir = os.path.join(cls.tmp, "tls")
        cls.token = secrets.token_hex(16)
        cls.calls = []

        def handle(method, path, body):
            cls.calls.append((method, path, body))
            if path == "/bad":
                raise ValueError("nope")
            return 200, {"success": True, "path": path}

        cls.cert, cls.key, cls.fp = tls_material(tls_args(cls.tls_dir), "127.0.0.1")
        cls.srv = make_server("127.0.0.1", 0, cls.token, handle, server_context(cls.cert, cls.key))
        serve_in_thread(cls.srv)
        cls.port = cls.srv.server_address[1]
        cls.base = f"https://127.0.0.1:{cls.port}"
        # client trusts exactly the daemon's certificate (also checks its SAN)
        cls.client_ctx = ssl.create_default_context(cafile=cls.cert)

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()
        cls.srv.server_close()
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def req(self, path, body=None, token=None, raw=None, base=None, ctx=None):
        data = raw if raw is not None else (json.dumps(body).encode() if body is not None else None)
        r = urllib.request.Request((base or self.base) + path, data=data, method="POST" if data is not None else "GET")
        if token:
            r.add_header("Authorization", f"Bearer {token}")
        try:
            with urllib.request.urlopen(r, timeout=10, context=ctx or self.client_ctx) as resp:
                return resp.status, json.loads(resp.read())
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read() or b"{}")

    def test_requires_token(self):
        n = len(self.calls)
        self.assertEqual(self.req("/status")[0], 401)
        self.assertEqual(self.req("/stop", {}, token="wrong-token-wrong-token-xx")[0], 401)
        self.assertEqual(self.req("/stop", {}, token=self.token + "x")[0], 401)
        self.assertEqual(len(self.calls), n)  # handler never reached

    def test_authorized_request_over_tls(self):
        status, body = self.req("/start", {"standoff": 10}, token=self.token)
        self.assertEqual((status, body["path"]), (200, "/start"))
        self.assertEqual(self.calls[-1], ("POST", "/start", {"standoff": 10}))

    def test_plain_http_is_refused(self):
        n = len(self.calls)
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        with self.assertRaises((http.client.HTTPException, ConnectionError, OSError)):
            conn.request("GET", "/status", headers={"Authorization": f"Bearer {self.token}"})
            conn.getresponse().read()
        conn.close()
        self.assertEqual(len(self.calls), n)

    def test_tls_below_1_2_is_refused(self):
        self.assertEqual(server_context(self.cert, self.key).minimum_version, ssl.TLSVersion.TLSv1_2)
        ctx = ssl.create_default_context(cafile=self.cert)
        try:
            with warnings.catch_warnings():
                warnings.simplefilter("ignore", DeprecationWarning)
                ctx.minimum_version = ssl.TLSVersion.TLSv1
                ctx.maximum_version = ssl.TLSVersion.TLSv1_1
        except (ValueError, ssl.SSLError):
            self.skipTest("this OpenSSL cannot even offer TLS 1.1")
        with self.assertRaises((ssl.SSLError, urllib.error.URLError, ConnectionError, OSError)):
            self.req("/status", token=self.token, ctx=ctx)

    def test_untrusted_certificate_is_refused_by_a_verifying_client(self):
        with self.assertRaises(urllib.error.URLError):
            self.req("/status", token=self.token, ctx=ssl.create_default_context())

    def test_body_limits(self):
        self.assertEqual(self.req("/start", raw=b"x" * (MAX_BODY + 1), token=self.token)[0], 413)
        self.assertEqual(self.req("/start", raw=b"[1,2]", token=self.token)[0], 400)
        self.assertEqual(self.req("/start", raw=b"{nope", token=self.token)[0], 400)
        self.assertEqual(self.req("/bad", {}, token=self.token)[0], 400)

    def test_generated_certificate_files(self):
        self.assertEqual(stat.S_IMODE(os.stat(self.tls_dir).st_mode), 0o700)
        self.assertEqual(stat.S_IMODE(os.stat(self.key).st_mode), 0o600)
        # fingerprint is the SHA-256 of the DER certificate, as openssl prints it
        out = subprocess.run(["openssl", "x509", "-in", self.cert, "-noout", "-fingerprint", "-sha256"],
                             capture_output=True, text=True, check=True).stdout
        self.assertEqual(out.strip().split("=", 1)[1].upper(), self.fp)
        # second start reuses it
        self.assertEqual(tls_material(tls_args(self.tls_dir), "127.0.0.1")[2], self.fp)
        with open(self.cert) as f:
            self.assertNotIn("PRIVATE KEY", f.read())

    def test_key_permissions_enforced(self):
        bad = os.path.join(self.tmp, "loose-key.pem")
        shutil.copy(self.key, bad)
        os.chmod(bad, 0o644)
        with self.assertRaises(ControlPortError):
            check_key_file(bad)
        with self.assertRaises(ControlPortError):
            tls_material(tls_args(None, cert=self.cert, key=bad), "127.0.0.1")
        with self.assertRaises(ControlPortError):
            tls_material(tls_args(None, cert=self.cert), "127.0.0.1")  # key missing

    def test_no_plain_server_and_no_openssl(self):
        with self.assertRaises(ControlPortError):
            make_server("127.0.0.1", 0, self.token, lambda *a: (200, {}), None)
        with mock.patch.object(control_port.shutil, "which", return_value=None):
            with self.assertRaises(ControlPortError) as cm:
                tls_material(tls_args(os.path.join(self.tmp, "none")), "127.0.0.1")
        self.assertIn("openssl", str(cm.exception))
        with self.assertRaises(ControlPortError):
            tls_material(tls_args(os.path.join(self.tmp, "x"), san="evil,name with space"), "127.0.0.1")

    def test_cert_names_listen_address(self):
        d = os.path.join(self.tmp, "named")
        cert, _key, _fp = tls_material(tls_args(d, san="companion.local"), "10.0.0.2")
        out = subprocess.run(["openssl", "x509", "-in", cert, "-noout", "-ext", "subjectAltName"],
                             capture_output=True, text=True, check=True).stdout
        for name in ("10.0.0.2", "companion.local", "127.0.0.1"):
            self.assertIn(name, out)


class TokenRulesTest(unittest.TestCase):
    def test_token_rules(self):
        with self.assertRaises(ControlPortError):
            check_token("short")
        with self.assertRaises(ControlPortError):
            check_token(None)
        self.assertFalse(authorized("Basic abc", "x" * 30))
        self.assertFalse(authorized(None, "x" * 30))
        self.assertTrue(authorized("Bearer " + "x" * 30, "x" * 30))


if __name__ == "__main__":
    unittest.main()
