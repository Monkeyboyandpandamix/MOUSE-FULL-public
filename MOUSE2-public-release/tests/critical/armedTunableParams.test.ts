import test from "node:test";
import assert from "node:assert/strict";
import { isArmedTunableParam } from "../../shared/armedTunableParams";

test("PARAM-ARMED: tuning gains, filters and speeds are on the list; safety and layout parameters are not", () => {
  for (const n of ["ATC_RAT_RLL_P", "atc_rat_yaw_i", "ATC_ANG_PIT_P", "PSC_VELXY_P", "INS_GYRO_FILTER", "INS_HNTCH_FREQ", "WPNAV_SPEED", "LOIT_SPEED",
    "RLL2SRV_P", "PTCH_RATE_D", "TECS_SPDWEIGHT", "NAVL1_PERIOD", "MC_ROLLRATE_P", "MPC_XY_CRUISE", "IMU_GYRO_CUTOFF", "FW_RR_P"]) {
    assert.equal(isArmedTunableParam(n), true, n);
  }
  for (const n of ["ARMING_CHECK", "FS_THR_ENABLE", "FS_GCS_ENABLE", "BATT_FS_LOW_ACT", "FRAME_CLASS", "FRAME_TYPE", "MOT_SPIN_ARM", "RCMAP_THROTTLE",
    "FLTMODE1", "FENCE_ENABLE", "FENCE_ALT_MAX", "ANGLE_MAX", "EK3_SRC1_POSXY", "INS_HNTCH_ENABLE", "SERIAL1_PROTOCOL", "NAV_DLL_ACT", "COM_OBL_RC_ACT",
    "MPC_XY_VEL_MAX", "ATC_RAT_RLL_PX", "XATC_RAT_RLL_P", ""]) {
    assert.equal(isArmedTunableParam(n), false, n);
  }
});
