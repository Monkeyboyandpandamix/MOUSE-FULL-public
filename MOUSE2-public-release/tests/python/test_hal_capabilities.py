"""The HAL capability table (server/hal/autopilot-capabilities.json) must say
what the mission bridge actually does. If this fails, the bridge and the
table disagree: fix them together (and run the SITL harness)."""
import json
import os
import sys
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.join(ROOT, "scripts"))

import mavlink_common  # noqa: E402
import mavlink_mission  # noqa: E402

with open(os.path.join(ROOT, "server", "hal", "autopilot-capabilities.json")) as f:
    TABLE = json.load(f)

MAVUTIL = mavlink_mission.offline_mavutil()
WP = {"lat": -35.3632, "lng": 149.1652, "altitude": 30, "action": "flythrough"}


def build(caps, waypoints):
    return mavlink_mission.build_mission_items(MAVUTIL, waypoints, ardupilot=caps["bridgeAutopilot"] == "ardupilot",
                                               px4=caps["bridgeAutopilot"] == "px4")


class CapabilityTableMatchesBridge(unittest.TestCase):
    def test_table_shape(self):
        self.assertEqual(TABLE["schemaVersion"], 1)
        self.assertIn("ardupilot", TABLE["autopilots"])

    def test_ardupilot_is_identified_by_the_bridge_constant(self):
        # The upload decides ArduPilot rules from this heartbeat value.
        self.assertEqual(TABLE["autopilots"]["ardupilot"]["mavAutopilot"], [mavlink_common.MAV_AUTOPILOT_ARDUPILOTMEGA])
        self.assertEqual(TABLE["autopilots"]["ardupilot"]["bridgeAutopilot"], "ardupilot")
        for name, caps in TABLE["autopilots"].items():
            if name != "ardupilot":
                self.assertNotIn(mavlink_common.MAV_AUTOPILOT_ARDUPILOTMEGA, caps["mavAutopilot"], name)

    def test_seq0_home_placeholder(self):
        for name, caps in TABLE["autopilots"].items():
            items = build(caps, [dict(WP), dict(WP, altitude=40)])
            self.assertEqual(len(items), 2 + (1 if caps["missionSeq0IsHome"] else 0), name)

    def test_condition_change_alt(self):
        mission = [dict(WP), {"action": "condition_change_alt", "actionParams": {"rateMps": 1, "targetAltM": 40}}]
        for name, caps in TABLE["autopilots"].items():
            if caps["refusesConditionChangeAlt"]:
                with self.assertRaisesRegex(ValueError, "change altitude", msg=name):
                    build(caps, mission)
            else:
                build(caps, mission)

    def test_do_jump_seq_offset(self):
        mission = [dict(WP), dict(WP, altitude=40), dict(WP, altitude=50),
                   {"action": "do_jump", "actionParams": {"targetSeq": 2, "repeatCount": 1}}]
        for name, caps in TABLE["autopilots"].items():
            items = build(caps, mission)
            jump = [i for i in items if i["command"] == 177][0]
            self.assertEqual(jump["params"][0], 2 + caps["doJumpSeqOffset"], name)
            # The seq it names is the planner's waypoint 2 as the vehicle stores it.
            target = items[int(jump["params"][0])]
            self.assertEqual(target["z"], 40.0, name)

    def test_offline_validate_names_match_the_table(self):
        # The adapter sends bridgeAutopilot to `validate`; it must pick the same rules.
        mission = [dict(WP), {"action": "condition_change_alt", "actionParams": {"rateMps": 1, "targetAltM": 40}}]
        for name, caps in TABLE["autopilots"].items():
            if caps["refusesConditionChangeAlt"]:
                with self.assertRaisesRegex(ValueError, "change altitude", msg=name):
                    mavlink_mission.validate_payload(MAVUTIL, {"waypoints": mission, "autopilot": caps["bridgeAutopilot"]})
            else:
                mavlink_mission.validate_payload(MAVUTIL, {"waypoints": mission, "autopilot": caps["bridgeAutopilot"]})

    def test_legacy_fence_rally(self):
        # The fence/rally bridges refuse (before sending anything) exactly where the table says.
        for name, caps in TABLE["autopilots"].items():
            for ap in caps["mavAutopilot"] or [0]:
                refusal = mavlink_common.legacy_fence_rally_refusal(ap, "Geofence")
                self.assertEqual(refusal is None, caps["legacyFenceRally"], name)


if __name__ == "__main__":
    unittest.main()
