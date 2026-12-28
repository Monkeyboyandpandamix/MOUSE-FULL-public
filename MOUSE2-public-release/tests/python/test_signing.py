"""Tests for MAVLink2 signing helpers in scripts/mavlink_common.py (RI-S9b).

No pymavlink or hardware required. Run: python3 -m unittest discover -s tests/python
"""
import hashlib
import os
import pathlib
import sys
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2] / "scripts"))
import mavlink_common as mc  # noqa: E402


class KeyFromEnvTests(unittest.TestCase):
    def test_unset_or_blank_means_no_signing(self):
        self.assertIsNone(mc.signing_key_from_env({}))
        self.assertIsNone(mc.signing_key_from_env({mc.SIGNING_KEY_ENV: "   "}))

    def test_hex_key_is_used_as_is(self):
        raw = "ab" * 32
        self.assertEqual(mc.signing_key_from_env({mc.SIGNING_KEY_ENV: raw}), bytes.fromhex(raw))

    def test_passphrase_matches_mavproxy_derivation(self):
        phrase = "correct horse battery staple"
        self.assertEqual(
            mc.signing_key_from_env({mc.SIGNING_KEY_ENV: phrase}),
            hashlib.sha256(phrase.encode()).digest(),
        )

    def test_short_passphrase_is_refused(self):
        with self.assertRaises(ValueError):
            mc.signing_key_from_env({mc.SIGNING_KEY_ENV: "short"})


class FakeSigning:
    def __init__(self):
        self.timestamp = 0


class FakeProto:
    def __init__(self):
        self.signing = FakeSigning()
        self.sent = []

    def send(self, msg, force_mavlink1=False):
        self.signing.timestamp += 1  # what pymavlink does per signed message
        self.sent.append((msg, self.signing.timestamp))


class FakeMav:
    def __init__(self):
        self.mav = FakeProto()
        self.setup = None

    def setup_signing(self, key, sign_outgoing=True, allow_unsigned_callback=None, link_id=None):
        self.setup = dict(key=key, sign_outgoing=sign_outgoing, allow_unsigned_callback=allow_unsigned_callback, link_id=link_id)
        self.mav.signing.timestamp = mc.signing_timestamp(mc.SIGNING_EPOCH + 100)


class ApplySigningTests(unittest.TestCase):
    def test_signs_outgoing_and_accepts_no_unsigned(self):
        mav = FakeMav()
        mc.apply_signing(mav, b"k" * 32, link_id=1, clock=lambda: mc.SIGNING_EPOCH + 100)
        self.assertEqual(mav.setup["link_id"], 1)
        self.assertTrue(mav.setup["sign_outgoing"])
        self.assertIsNone(mav.setup["allow_unsigned_callback"])

    def test_timestamp_follows_the_wall_clock(self):
        # A long-lived process must not fall behind a later one on the same
        # stream, or the vehicle drops its messages as replays.
        now = [mc.SIGNING_EPOCH + 100]
        mav = FakeMav()
        mc.apply_signing(mav, b"k" * 32, link_id=0, clock=lambda: now[0])
        mav.mav.send("a")
        now[0] += 60
        mav.mav.send("b")
        (_, t1), (_, t2) = mav.mav.sent
        self.assertGreaterEqual(t2 - t1, 60 * 100_000)
        # ...and never goes backwards if the clock does.
        now[0] -= 120
        mav.mav.send("c")
        self.assertGreater(mav.mav.sent[2][1], t2)

    def test_timestamp_units(self):
        self.assertEqual(mc.signing_timestamp(mc.SIGNING_EPOCH + 1.5), 150_000)
        self.assertEqual(mc.signing_timestamp(0), 0)


class FakeMavutil:
    current_dialect = "ardupilotmega"

    def __init__(self):
        self.dialects = []
        self.conn = FakeMav()

    def mavlink20(self):
        return "MAVLINK20" in os.environ

    def set_dialect(self, d):
        self.dialects.append(d)

    def mavlink_connection(self, conn_str, autoreconnect=False):
        self.conn_str = conn_str
        return self.conn


class OpenMavlinkTests(unittest.TestCase):
    def setUp(self):
        self._saved = os.environ.pop("MAVLINK20", None)

    def tearDown(self):
        os.environ.pop("MAVLINK20", None)
        if self._saved is not None:
            os.environ["MAVLINK20"] = self._saved

    def test_without_key_nothing_changes(self):
        mu = FakeMavutil()
        mav = mc.open_mavlink(mu, "tcp:127.0.0.1:5760", env={})
        self.assertIsNone(mav.setup)
        self.assertNotIn("MAVLINK20", os.environ)
        self.assertEqual(mu.dialects, [])

    def test_with_key_switches_to_mavlink2_before_connecting_and_signs(self):
        mu = FakeMavutil()
        mav = mc.open_mavlink(mu, "tcp:127.0.0.1:5763", link_id=mc.LINK_ID_TELEMETRY_STREAM, env={mc.SIGNING_KEY_ENV: "ab" * 32})
        self.assertEqual(os.environ.get("MAVLINK20"), "1")
        self.assertEqual(mu.dialects, ["ardupilotmega"])
        self.assertEqual(mav.setup["key"], bytes.fromhex("ab" * 32))
        self.assertEqual(mav.setup["link_id"], mc.LINK_ID_TELEMETRY_STREAM)


class NoHeartbeatMessageTests(unittest.TestCase):
    def test_mentions_signing_only_when_a_key_is_set(self):
        self.assertEqual(mc.no_heartbeat_message({}), "No heartbeat received")
        self.assertIn("signing", mc.no_heartbeat_message({mc.SIGNING_KEY_ENV: "ab" * 32}))
        self.assertIn("signing", mc.no_heartbeat_message({mc.SIGNING_KEY_ENV: "bad"}))

if __name__ == "__main__":
    unittest.main()
