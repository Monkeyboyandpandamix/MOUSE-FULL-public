/**
 * PARAM-ARMED (owner decision 2026-12-08: "tunable list only").
 *
 * While a vehicle is armed (or its state cannot be confirmed), the Parameters
 * panel may write only these in-flight tuning parameters: controller gains,
 * gyro/accel filters and navigation speeds/accelerations, the values pilots
 * adjust during tuning flights. Everything else (failsafes, arming checks,
 * frame and motor layout, RC mapping, flight modes, fences, attitude and
 * altitude limits, EKF/sensor selection, notch enable/reboot-only settings)
 * needs the vehicle disarmed. Each write is still read back by the bridge.
 *
 * ArduPilot (Copter and Plane) and PX4 (multicopter and fixed-wing) names;
 * names are matched whole, uppercase.
 */
const TUNABLE_PATTERNS: RegExp[] = [
  // ArduCopter attitude and rate controllers
  /^ATC_RAT_(RLL|PIT|YAW)_(P|I|D|FF|IMAX|FLTD|FLTT|FLTE|SMAX|D_FF|NTF|NEF|PDMX)$/,
  /^ATC_ANG_(RLL|PIT|YAW)_P$/,
  /^ATC_ACCEL_(R|P|Y)_MAX$/,
  /^ATC_INPUT_TC$/,
  /^ATC_THR_MIX_(MAN|MIN|MAX)$/,
  // ArduCopter position controller
  /^PSC_(POSXY|POSZ)_P$/,
  /^PSC_(VELXY|VELZ)_(P|I|D|IMAX|FLTE|FLTD|FF)$/,
  /^PSC_ACCZ_(P|I|D|IMAX|FLTE|FLTD|FLTT|FF|SMAX|D_FF)$/,
  // ArduPilot filters (frequencies and bandwidths only, not enables)
  /^INS_(GYRO|ACCEL)_FILTER$/,
  /^INS_HNTC?H_(FREQ|BW|ATT)$/,
  /^INS_HNTCH2_(FREQ|BW|ATT)$/,
  // ArduCopter navigation speeds and accelerations
  /^WPNAV_(SPEED|SPEED_UP|SPEED_DN|ACCEL|ACCEL_Z|RADIUS|JERK)$/,
  /^LOIT_(SPEED|ACC_MAX|BRK_ACCEL|BRK_DELAY|BRK_JERK)$/,
  /^PILOT_(SPEED_UP|SPEED_DN|ACCEL_Z|Y_RATE|Y_EXPO)$/,
  // ArduPlane attitude, rate, TECS and L1/navigation tuning
  /^(RLL|PTCH|YAW)2SRV_(P|I|D|IMAX|RLL|INT|DAMP|TCONST|RMAX|RMAX_UP|RMAX_DN)$/,
  /^(RLL|PTCH|YAW)_RATE_(P|I|D|FF|IMAX|FLTD|FLTT|FLTE|SMAX)$/,
  /^TECS_(SPDWEIGHT|PTCH_DAMP|THR_DAMP|TIME_CONST|INTEG_GAIN|RLL2THR|VERT_ACC|HGT_OMEGA|SPD_OMEGA)$/,
  /^NAVL1_(PERIOD|DAMPING)$/,
  // PX4 multicopter
  /^MC_(ROLL|PITCH|YAW)RATE_(P|I|D|K|FF|MAX)$/,
  /^MC_(ROLL|PITCH|YAW)_P$/,
  /^MC_(ROLL|PITCH)RATE_MAX$/,
  /^MPC_XY_(P|VEL_P_ACC|VEL_I_ACC|VEL_D_ACC|CRUISE)$/,
  /^MPC_Z_(P|VEL_P_ACC|VEL_I_ACC|VEL_D_ACC)$/,
  /^MPC_(ACC_HOR|ACC_HOR_MAX|ACC_UP_MAX|ACC_DOWN_MAX|JERK_AUTO|JERK_MAX)$/,
  /^IMU_(GYRO|DGYRO|ACCEL)_CUTOFF$/,
  // PX4 fixed-wing
  /^FW_(RR|PR|YR)_(P|I|D|FF|IMAX)$/,
  /^FW_(R|P)_TC$/,
  /^FW_T_(SPDWEIGHT|PTCH_DAMP|THR_DAMP|TIME_CONST|I_GAIN_PIT|I_GAIN_THR)$/,
];

export function isArmedTunableParam(name: string): boolean {
  const n = String(name || "").trim().toUpperCase();
  return TUNABLE_PATTERNS.some((re) => re.test(n));
}
