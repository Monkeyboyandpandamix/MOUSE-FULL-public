"""RI-S11: BME688 gas estimates are indicative and never claim GOOD without a baseline."""
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "scripts"))
import bme688_monitor as bm  # noqa: E402

GAS = {"voc_ppm": 0, "vsc_ppb": 0, "co2_ppm": 400, "h2_ppm": 0, "co_ppm": 0, "ethanol_ppm": 0}


class Bme688RiskTests(unittest.TestCase):
    def test_unknown_until_baseline(self):
        level, desc = bm.assess_health_risk(dict(GAS), ready=False)
        self.assertEqual(level, "UNKNOWN")
        self.assertIn("baseline", desc)

    def test_never_critical_or_evacuate(self):
        level, desc = bm.assess_health_risk(dict(GAS, co_ppm=500), ready=True)
        self.assertEqual(level, "HIGH")
        self.assertNotIn("EVACUATE", desc.upper())
        self.assertIn("calibrated", desc)

    def test_clean_air_is_indicative(self):
        level, desc = bm.assess_health_risk(dict(GAS), ready=True)
        self.assertEqual(level, "GOOD")
        self.assertIn("indicative", desc)

    def test_simulated_is_labelled(self):
        data = bm.generate_simulated_data()
        self.assertEqual(data["healthRisk"], "SIMULATED")
        self.assertFalse(data["gasEstimatesCalibrated"])


if __name__ == "__main__":
    unittest.main()
