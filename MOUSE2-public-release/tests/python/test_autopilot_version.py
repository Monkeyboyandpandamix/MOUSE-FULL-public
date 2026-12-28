"""HAL firmware detection: scripts/mavlink_autopilot_version.py (no pymavlink needed)."""
import importlib.util
import pathlib
import unittest

SCRIPT = pathlib.Path(__file__).resolve().parents[2] / "scripts" / "mavlink_autopilot_version.py"
spec = importlib.util.spec_from_file_location("mavlink_autopilot_version", SCRIPT)
av = importlib.util.module_from_spec(spec)
spec.loader.exec_module(av)


class Msg:
    def __init__(self, mtype, src=1, **fields):
        self._type = mtype
        self._src = src
        self.__dict__.update(fields)

    def get_type(self):
        return self._type

    def get_srcSystem(self):
        return self._src


class Clock:
    def __init__(self):
        self.t = 1000.0

    def __call__(self):
        return self.t


class FakeMav:
    """Answers each COMMAND_LONG with the messages `replies[command]` (then silence, advancing the clock)."""

    def __init__(self, replies, clock):
        self.target_system = 1
        self.target_component = 1
        self.sent = []
        self.queue = []
        self.replies = replies
        self.clock = clock
        outer = self

        class _M:
            def command_long_send(self, sys, comp, command, conf, p1, *rest):
                outer.sent.append((command, p1))
                outer.queue.extend(outer.replies.get(command, []))

        self.mav = _M()

    def recv_match(self, type=None, blocking=True, timeout=None):
        if self.queue:
            return self.queue.pop(0)
        self.clock.t += timeout or 0.5
        return None


def version_msg(src=1, sw=(4 << 24) | (7 << 16) | (3 << 8) | 255, caps=8192 + 32):
    return Msg(
        "AUTOPILOT_VERSION", src=src, flight_sw_version=sw, capabilities=caps,
        flight_custom_version=list(b"a1b2c3d4"), board_version=0, vendor_id=4660, product_id=22136,
    )


class DecodeTest(unittest.TestCase):
    def test_sw_version(self):
        self.assertEqual(av.decode_sw_version((4 << 24) | (7 << 16) | (3 << 8) | 255), ("4.7.3", "official"))
        self.assertEqual(av.decode_sw_version((1 << 24) | (15 << 16) | (0 << 8) | 192), ("1.15.0", "rc"))
        self.assertEqual(av.decode_sw_version((4 << 24) | (8 << 16) | 193)[1], "rc")
        self.assertEqual(av.decode_sw_version(0), (None, None))
        self.assertEqual(av.decode_sw_version(None), (None, None))

    def test_custom_version(self):
        self.assertEqual(av.decode_custom_version(list(b"A1B2C3D4")), "a1b2c3d4")
        self.assertEqual(av.decode_custom_version([0xDE, 0xAD, 0xBE, 0xEF, 0, 1, 2, 3]), "deadbeef00010203")
        self.assertIsNone(av.decode_custom_version([0] * 8))
        self.assertIsNone(av.decode_custom_version(None))


class RequestTest(unittest.TestCase):
    def test_request_message_answered(self):
        clock = Clock()
        mav = FakeMav({512: [version_msg()]}, clock)
        info, status = av.request_autopilot_version(mav, 2.0, clock=clock)
        self.assertEqual(status, "ok")
        self.assertEqual(info["version"], "4.7.3")
        self.assertEqual(info["request"], "request_message")
        self.assertEqual(info["capabilities"], 8192 + 32)
        self.assertEqual(info["customVersion"], "a1b2c3d4")
        self.assertEqual(mav.sent, [(512, 148)])

    def test_falls_back_when_refused(self):
        clock = Clock()
        mav = FakeMav({512: [Msg("COMMAND_ACK", command=512, result=3)], 520: [version_msg()]}, clock)
        info, status = av.request_autopilot_version(mav, 2.0, clock=clock)
        self.assertEqual(status, "ok")
        self.assertEqual(info["request"], "request_autopilot_capabilities")
        self.assertEqual(mav.sent, [(512, 148), (520, 1)])

    def test_falls_back_when_silent(self):
        clock = Clock()
        mav = FakeMav({520: [version_msg()]}, clock)
        info, status = av.request_autopilot_version(mav, 2.0, clock=clock)
        self.assertEqual(status, "ok")
        self.assertEqual([c for c, _ in mav.sent], [512, 520])

    def test_not_answered_degrades(self):
        clock = Clock()
        mav = FakeMav({}, clock)
        start = clock.t
        info, status = av.request_autopilot_version(mav, 2.0, clock=clock)
        self.assertIsNone(info)
        self.assertEqual(status, "not-answered")
        self.assertLessEqual(clock.t - start, 2.6, "gives up within the time allowed")

    def test_other_systems_are_ignored(self):
        clock = Clock()
        mav = FakeMav({512: [version_msg(src=255)], 520: [version_msg(src=255)]}, clock)
        info, status = av.request_autopilot_version(mav, 2.0, clock=clock)
        self.assertIsNone(info)
        self.assertEqual(status, "not-answered")

    def test_zero_version(self):
        clock = Clock()
        mav = FakeMav({512: [version_msg(sw=0, caps=0)]}, clock)
        info, status = av.request_autopilot_version(mav, 2.0, clock=clock)
        self.assertEqual(status, "no-version")
        self.assertIsNone(info["version"])
        self.assertEqual(info["capabilities"], 0)

    def test_accepted_ack_keeps_waiting(self):
        clock = Clock()
        mav = FakeMav({512: [Msg("COMMAND_ACK", command=512, result=0), version_msg()]}, clock)
        info, status = av.request_autopilot_version(mav, 2.0, clock=clock)
        self.assertEqual(status, "ok")
        self.assertEqual(mav.sent, [(512, 148)])


if __name__ == "__main__":
    unittest.main()
