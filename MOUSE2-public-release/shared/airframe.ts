/**
 * Multirotor airframes as ArduPilot (Copter 4.x) defines them: what the flight
 * controller says it is (detection), what the app may configure (profiles),
 * and custom motor matrices for frames ArduPilot has no built-in class for
 * (5 motors), which run as a Lua script on the flight controller.
 *
 * Every number here is taken from the ArduPilot source; where it came from is
 * noted next to it. The flight controller does all mixing and stabilization:
 * nothing in this file drives a motor.
 */

// libraries/AP_Motors/AP_Motors_Class.h, enum motor_frame_class (FRAME_CLASS).
export const FRAME_CLASS = {
  UNDEFINED: 0,
  QUAD: 1,
  HEXA: 2,
  OCTA: 3,
  OCTAQUAD: 4,
  Y6: 5,
  HELI: 6,
  TRI: 7,
  SINGLE: 8,
  COAX: 9,
  BICOPTER: 10,
  HELI_DUAL: 11,
  DODECAHEXA: 12,
  HELI_QUAD: 13,
  DECA: 14,
  SCRIPTING_MATRIX: 15,
  SCRIPTING_6DOF: 16,
  DYNAMIC_SCRIPTING_MATRIX: 17,
} as const;

export const FRAME_CLASS_NAMES: Record<number, string> = {
  0: "Undefined", 1: "Quad", 2: "Hexa", 3: "Octa", 4: "OctaQuad", 5: "Y6", 6: "Heli", 7: "Tri",
  8: "SingleCopter", 9: "CoaxCopter", 10: "BiCopter", 11: "Heli Dual", 12: "DodecaHexa", 13: "HeliQuad",
  14: "Deca", 15: "Scripting Matrix", 16: "6DoF Scripting", 17: "Dynamic Scripting Matrix",
};

// enum motor_frame_type (FRAME_TYPE); ArduCopter/Parameters.cpp @Values.
export const FRAME_TYPE_NAMES: Record<number, string> = {
  0: "Plus", 1: "X", 2: "V", 3: "H", 4: "V-Tail", 5: "A-Tail", 6: "Plus (reversed)", 10: "Y6B", 11: "Y6F",
  12: "BetaFlight X", 13: "DJI X", 14: "Clockwise X", 15: "I", 16: "NYT Plus", 17: "NYT X",
  18: "BetaFlight X reversed", 19: "Y4", 20: "X co-rotating", 21: "Clockwise X co-rotating",
};

/** Motors per built-in frame class (AP_MotorsMatrix setup_*_matrix, AP_MotorsTri). */
const MOTORS_PER_CLASS: Record<number, number> = { 1: 4, 2: 6, 3: 8, 4: 8, 5: 6, 7: 3, 12: 12, 14: 10 };

/** Frame types whose motors deliberately have different throttle factors: ArduPilot skips its motor-loss check for them. */
const CO_ROTATING_TYPES = new Set([20, 21]);

// libraries/SRV_Channel/SRV_Channel.h: k_motor1..8 = 33..40, k_motor9..12 = 82..85, k_motor13..32 = 160..179.
export function motorNumberForFunction(fn: number): number | null {
  if (!Number.isInteger(fn)) return null;
  if (fn >= 33 && fn <= 40) return fn - 32;
  if (fn >= 82 && fn <= 85) return fn - 73;
  if (fn >= 160 && fn <= 179) return fn - 147;
  return null;
}

export function motorFunctionFor(motor: number): number | null {
  if (!Number.isInteger(motor)) return null;
  if (motor >= 1 && motor <= 8) return motor + 32;
  if (motor >= 9 && motor <= 12) return motor + 73;
  if (motor >= 13 && motor <= 32) return motor + 147;
  return null;
}

/** One motor of a layout. Factors follow AP_MotorsMatrix::add_motor: roll = cos(angle + 90), pitch = cos(angle). */
export interface LayoutMotor {
  /** ArduPilot motor number, 1-based (output function MotorN). */
  motor: number;
  /** Degrees clockwise from the nose; null for raw-factor layouts (H, Y6). */
  angleDeg: number | null;
  roll: number;
  pitch: number;
  /** +1 counter-clockwise, -1 clockwise (AP_MOTORS_MATRIX_YAW_FACTOR_CCW / _CW). */
  yaw: number;
  /** Order in the motor test. */
  testOrder: number;
}

export interface FrameLayout {
  frameClass: number;
  frameType: number | null;
  label: string;
  motors: LayoutMotor[];
  /** Tricopter tail servo: ArduPilot drives it with output function Motor7 (AP_MotorsTri, AP_MOTORS_CH_TRI_YAW = CH_7). */
  tailServoMotor?: number;
}

const CW = -1;
const CCW = 1;
const r6 = (v: number) => Math.round(v * 1e6) / 1e6;
const byAngle = (defs: Array<[number, number, number]>): LayoutMotor[] =>
  defs.map(([angle, yaw, order], i) => ({
    motor: i + 1,
    angleDeg: angle,
    roll: r6(Math.cos(((angle + 90) * Math.PI) / 180)),
    pitch: r6(Math.cos((angle * Math.PI) / 180)),
    yaw,
    testOrder: order,
  }));
const raw = (defs: Array<[number, number, number, number]>): LayoutMotor[] =>
  defs.map(([roll, pitch, yaw, order], i) => ({ motor: i + 1, angleDeg: null, roll, pitch, yaw, testOrder: order }));

/**
 * Layouts copied from libraries/AP_Motors/AP_MotorsMatrix.cpp (setup_quad/hexa/
 * octa/y6_matrix) and AP_MotorsTri.cpp. Key: `${FRAME_CLASS}:${FRAME_TYPE}`.
 */
const LAYOUTS: Record<string, Omit<FrameLayout, "frameClass" | "frameType">> = {
  "1:0": { label: "Quad +", motors: byAngle([[90, CCW, 2], [-90, CCW, 4], [0, CW, 1], [180, CW, 3]]) },
  "1:1": { label: "Quad X", motors: byAngle([[45, CCW, 1], [-135, CCW, 3], [-45, CW, 4], [135, CW, 2]]) },
  "1:3": { label: "Quad H", motors: byAngle([[45, CW, 1], [-135, CW, 3], [-45, CCW, 4], [135, CCW, 2]]) },
  "2:0": { label: "Hexa +", motors: byAngle([[0, CW, 1], [180, CCW, 4], [-120, CW, 5], [60, CCW, 2], [-60, CCW, 6], [120, CW, 3]]) },
  "2:1": { label: "Hexa X", motors: byAngle([[90, CW, 2], [-90, CCW, 5], [-30, CW, 6], [150, CCW, 3], [30, CCW, 1], [-150, CW, 4]]) },
  "3:0": { label: "Octa +", motors: byAngle([[0, CW, 1], [180, CW, 5], [45, CCW, 2], [135, CCW, 4], [-45, CCW, 8], [-135, CCW, 6], [-90, CW, 7], [90, CW, 3]]) },
  "3:1": { label: "Octa X", motors: byAngle([[22.5, CW, 1], [-157.5, CW, 5], [67.5, CCW, 2], [157.5, CCW, 4], [-22.5, CCW, 8], [-112.5, CCW, 6], [-67.5, CW, 7], [112.5, CW, 3]]) },
  // Y6 "default" layout is used for every FRAME_TYPE except Y6B (10) and Y6F (11).
  "5:*": { label: "Y6", motors: raw([[-1, 0.666, CCW, 2], [1, 0.666, CW, 5], [1, 0.666, CCW, 6], [0, -1.333, CW, 4], [-1, 0.666, CW, 1], [0, -1.333, CCW, 3]]) },
  "5:10": { label: "Y6B", motors: raw([[-1, 0.5, CW, 1], [-1, 0.5, CCW, 2], [0, -1, CW, 3], [0, -1, CCW, 4], [1, 0.5, CW, 5], [1, 0.5, CCW, 6]]) },
  // Tricopter: motors 1, 2 and 4 (AP_MotorsTri::init), tail servo on Motor7. Positions from libraries/SITL/SIM_Frame.cpp tri_motors.
  "7:*": {
    label: "Tri",
    motors: [
      { motor: 1, angleDeg: 60, roll: r6(Math.cos((150 * Math.PI) / 180)), pitch: r6(Math.cos((60 * Math.PI) / 180)), yaw: 0, testOrder: 1 },
      { motor: 2, angleDeg: -60, roll: r6(Math.cos((30 * Math.PI) / 180)), pitch: r6(Math.cos((-60 * Math.PI) / 180)), yaw: 0, testOrder: 3 },
      { motor: 4, angleDeg: 180, roll: 0, pitch: -1, yaw: 0, testOrder: 2 },
    ],
    tailServoMotor: 7,
  },
};

export function layoutFor(frameClass: number, frameType: number | null): FrameLayout | null {
  const exact = LAYOUTS[`${frameClass}:${frameType}`];
  const anyType = LAYOUTS[`${frameClass}:*`];
  const y6Special = frameClass === FRAME_CLASS.Y6 && (frameType === 10 || frameType === 11);
  const hit = exact ?? (y6Special ? undefined : anyType);
  return hit ? { frameClass, frameType, ...hit } : null;
}

// ---------------------------------------------------------------------------
// Detection: what the flight controller is configured as.

export interface DetectedOutput {
  /** Servo/ESC output channel, 1-based (SERVOn). */
  channel: number;
  /** ArduPilot motor number driven by that output. */
  motor: number;
}

export interface DetectedAirframe {
  frameClass: number | null;
  frameClassName: string | null;
  frameType: number | null;
  frameTypeName: string | null;
  /** Number of motors; null when it cannot be known (e.g. scripting matrix with no motor outputs). */
  motorCount: number | null;
  /** "frame" when the frame class fixes the count, "outputs" when counted from SERVOn_FUNCTION (scripting matrix). */
  motorCountSource: "frame" | "outputs" | null;
  layout: FrameLayout | null;
  /** Motor number -> output channels that drive it. */
  outputs: DetectedOutput[];
  /** Motors the frame needs that no output drives: ArduPilot refuses to arm ("no SERVOx_FUNCTION set to MotorN"). */
  missingMotors: number[];
  /** Tricopter only: true when an output carries the tail servo (Motor7). */
  tailServo: boolean | null;
  /**
   * Whether the frame has the redundancy to keep flying with one motor out.
   * ArduPilot's motor-loss handling (thrust boost) only engages with 6 or
   * more motors and not on co-rotating frames (AP_MotorsMatrix::check_for_failed_motor).
   */
  motorLossTolerant: boolean;
  /** Output PWM range used to normalise outputs (MOT_PWM_MIN/MAX, 1000/2000 when unset). */
  pwmMin: number;
  pwmMax: number;
  /** Highest normalised output ArduPilot drives a motor to (MOT_SPIN_MAX, 0.95 when unset): "saturated". */
  spinMax: number;
  /** "ok" when the frame is a supported multirotor that can arm, else a reason. */
  status: "ok" | "unsupported" | "incomplete" | "unknown";
  warnings: string[];
}

/** Parameters detection reads. SERVO17..32 exist only on boards with that many outputs; missing ones are fine. */
export const DETECTION_PARAMS: string[] = [
  "FRAME_CLASS",
  "FRAME_TYPE",
  "MOT_PWM_MIN",
  "MOT_PWM_MAX",
  "MOT_PWM_TYPE",
  "MOT_SPIN_MAX",
  "SCR_ENABLE",
  ...Array.from({ length: 32 }, (_, i) => `SERVO${i + 1}_FUNCTION`),
];

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

export function detectAirframe(params: Record<string, unknown>): DetectedAirframe {
  const frameClass = num(params.FRAME_CLASS);
  const frameTypeRaw = num(params.FRAME_TYPE);
  const frameType = frameTypeRaw === null ? null : Math.round(frameTypeRaw);
  const warnings: string[] = [];
  const outputs: DetectedOutput[] = [];
  for (let ch = 1; ch <= 32; ch += 1) {
    const fn = num(params[`SERVO${ch}_FUNCTION`]);
    if (fn === null) continue;
    const motor = motorNumberForFunction(Math.round(fn));
    if (motor !== null) outputs.push({ channel: ch, motor });
  }
  const pwmMinRaw = num(params.MOT_PWM_MIN) ?? 0;
  const pwmMaxRaw = num(params.MOT_PWM_MAX) ?? 0;
  // MOT_PWM_MIN/MAX of 0 mean "use the throttle channel's range"; 1000/2000 is the usual value.
  const pwmMin = pwmMinRaw > 0 ? pwmMinRaw : 1000;
  const pwmMax = pwmMaxRaw > pwmMin ? pwmMaxRaw : 2000;
  const spinMaxRaw = num(params.MOT_SPIN_MAX);
  const spinMax = spinMaxRaw !== null && spinMaxRaw >= 0.5 && spinMaxRaw <= 1 ? spinMaxRaw : 0.95;

  const base = {
    frameClass,
    frameClassName: frameClass === null ? null : FRAME_CLASS_NAMES[frameClass] ?? `class ${frameClass}`,
    frameType,
    frameTypeName: frameType === null ? null : FRAME_TYPE_NAMES[frameType] ?? `type ${frameType}`,
    outputs,
    pwmMin,
    pwmMax,
    spinMax,
  };

  if (frameClass === null) {
    return { ...base, motorCount: null, motorCountSource: null, layout: null, missingMotors: [], tailServo: null, motorLossTolerant: false, status: "unknown", warnings: ["FRAME_CLASS could not be read"] };
  }

  const isScripting = frameClass === FRAME_CLASS.SCRIPTING_MATRIX || frameClass === FRAME_CLASS.DYNAMIC_SCRIPTING_MATRIX;
  const fixedCount = MOTORS_PER_CLASS[frameClass];
  if (!isScripting && fixedCount === undefined) {
    return {
      ...base, motorCount: null, motorCountSource: null, layout: null, missingMotors: [], tailServo: null, motorLossTolerant: false,
      status: "unsupported",
      warnings: [`${base.frameClassName} is not a multirotor frame this app models; motor monitoring is off.`],
    };
  }

  const layout = isScripting ? null : layoutFor(frameClass, frameType);
  const driven = new Set(outputs.map((o) => o.motor));
  let motorCount: number | null;
  let expected: number[];
  if (isScripting) {
    // The motor matrix lives in a Lua script; the outputs assigned to motor functions are the best count available.
    const motorsDriven = Array.from(driven).sort((a, b) => a - b);
    motorCount = motorsDriven.length || null;
    expected = motorsDriven;
    if (num(params.SCR_ENABLE) === 0) warnings.push("SCR_ENABLE is 0: a scripting motor matrix cannot load, the vehicle will not arm.");
    warnings.push("Scripting matrix: motor count is taken from the outputs set to motor functions; the layout is in the script on the flight controller.");
  } else {
    motorCount = fixedCount;
    expected = layout ? layout.motors.map((m) => m.motor) : Array.from({ length: fixedCount }, (_, i) => i + 1);
    if (!layout) warnings.push(`${base.frameClassName} ${base.frameTypeName ?? ""}: motor positions are not modelled here; count and outputs still apply.`.replace(/\s+:/, ":"));
  }
  const missingMotors = expected.filter((m) => !driven.has(m));
  let tailServo: boolean | null = null;
  if (frameClass === FRAME_CLASS.TRI) {
    tailServo = driven.has(7);
    if (!tailServo) warnings.push("Tricopter: no output is set to Motor7 (function 39) for the tail servo; ArduPilot will not arm.");
  }
  for (const m of missingMotors) warnings.push(`Motor ${m} has no output (SERVOn_FUNCTION ${motorFunctionFor(m)}); ArduPilot will not arm.`);

  const motorLossTolerant =
    motorCount !== null && motorCount >= 6 && frameClass !== FRAME_CLASS.TRI && !(frameType !== null && CO_ROTATING_TYPES.has(frameType));
  const incomplete = missingMotors.length > 0 || tailServo === false || motorCount === null;
  return {
    ...base,
    motorCount,
    motorCountSource: isScripting ? "outputs" : "frame",
    layout,
    missingMotors,
    tailServo,
    motorLossTolerant,
    status: incomplete ? "incomplete" : "ok",
    warnings,
  };
}

/** Motor number -> first output channel driving it (for reading SERVO_OUTPUT_RAW / ESC telemetry per motor). */
export function motorChannels(frame: Pick<DetectedAirframe, "outputs" | "layout" | "motorCount">): Array<{ motor: number; channel: number | null }> {
  const first = new Map<number, number>();
  for (const o of frame.outputs) if (!first.has(o.motor)) first.set(o.motor, o.channel);
  const motors = frame.layout
    ? frame.layout.motors.map((m) => m.motor)
    : Array.from(new Set(frame.outputs.map((o) => o.motor))).sort((a, b) => a - b);
  return motors.map((motor) => ({ motor, channel: first.get(motor) ?? null }));
}

// ---------------------------------------------------------------------------
// Custom motor matrix (FRAME_CLASS 15) as a Lua script.

export interface MotorGeometry {
  /** Degrees clockwise from the nose. */
  angleDeg: number;
  spin: "cw" | "ccw";
  /** Motor-test order (1..n); defaults to the motor number. */
  testOrder?: number;
}

export const MIN_MATRIX_MOTORS = 3;
export const MAX_MATRIX_MOTORS = 12;
export const MOTOR_MATRIX_SCRIPT_NAME = "mouse_motor_matrix.lua";

/** Problems that make a geometry unflyable or ambiguous; empty when it is usable. */
export function validateGeometry(motors: unknown): string[] {
  if (!Array.isArray(motors)) return ["motors must be an array"];
  const errors: string[] = [];
  if (motors.length < MIN_MATRIX_MOTORS || motors.length > MAX_MATRIX_MOTORS) {
    errors.push(`a motor matrix needs ${MIN_MATRIX_MOTORS}-${MAX_MATRIX_MOTORS} motors (got ${motors.length})`);
    return errors;
  }
  const orders: number[] = [];
  motors.forEach((m: any, i) => {
    const angle = m?.angleDeg;
    if (typeof angle !== "number" || !Number.isFinite(angle) || angle < -360 || angle > 360) errors.push(`motor ${i + 1}: angleDeg must be a number in [-360, 360]`);
    if (m?.spin !== "cw" && m?.spin !== "ccw") errors.push(`motor ${i + 1}: spin must be "cw" or "ccw"`);
    const order = m?.testOrder ?? i + 1;
    if (!Number.isInteger(order) || order < 1 || order > motors.length) errors.push(`motor ${i + 1}: testOrder must be 1-${motors.length}`);
    orders.push(order);
  });
  if (errors.length) return errors;
  if (new Set(orders).size !== orders.length) errors.push("testOrder values must be unique");
  const spins = new Set(motors.map((m: any) => m.spin));
  if (spins.size < 2) errors.push("all motors spin the same way: there is no yaw control");
  const rolls = motors.map((m: any) => Math.cos(((m.angleDeg + 90) * Math.PI) / 180));
  const pitches = motors.map((m: any) => Math.cos((m.angleDeg * Math.PI) / 180));
  // Roll and pitch authority both need motors on both sides of the axis.
  if (Math.max(...rolls) < 0.2 || Math.min(...rolls) > -0.2) errors.push("motors are not on both sides of the roll axis");
  if (Math.max(...pitches) < 0.2 || Math.min(...pitches) > -0.2) errors.push("motors are not on both sides of the pitch axis");
  const angles = motors.map((m: any) => ((m.angleDeg % 360) + 360) % 360);
  for (let i = 0; i < angles.length; i += 1) {
    for (let j = i + 1; j < angles.length; j += 1) {
      const d = Math.abs(angles[i] - angles[j]);
      if (Math.min(d, 360 - d) < 1e-6) errors.push(`motors ${i + 1} and ${j + 1} are at the same angle (use a coaxial frame class instead)`);
    }
  }
  return errors;
}

/** Roll/pitch/yaw factors exactly as AP_MotorsMatrix::add_motor computes them. */
export function geometryFactors(motors: MotorGeometry[]): LayoutMotor[] {
  return motors.map((m, i) => ({
    motor: i + 1,
    angleDeg: m.angleDeg,
    roll: r6(Math.cos(((m.angleDeg + 90) * Math.PI) / 180)),
    pitch: r6(Math.cos((m.angleDeg * Math.PI) / 180)),
    yaw: m.spin === "ccw" ? CCW : CW,
    testOrder: m.testOrder ?? i + 1,
  }));
}

/**
 * The Lua script for FRAME_CLASS 15 (Scripting Matrix). Bindings used:
 * MotorsMatrix:add_motor_raw(motor_index0, roll, pitch, yaw, test_order),
 * MotorsMatrix:init(n), motors:set_frame_string(s) - see
 * libraries/AP_Scripting/examples/MotorMatrix_setup.lua. ArduPilot normalises
 * the factors in init().
 */
export function generateMotorMatrixLua(motors: MotorGeometry[], frameName = "custom"): string {
  const errors = validateGeometry(motors);
  if (errors.length) throw new RangeError(`invalid motor geometry: ${errors.join("; ")}`);
  const safeName = String(frameName).replace(/[^A-Za-z0-9 _.-]/g, "").slice(0, 32) || "custom";
  const factors = geometryFactors(motors);
  const lines = [
    "-- Generated by M.O.U.S.E. GCS: custom motor matrix for FRAME_CLASS 15 (Scripting Matrix).",
    "-- Needs SCR_ENABLE=1. Motor N is driven by the output set to SERVOx_FUNCTION MotorN.",
    "-- Do not edit by hand; regenerate from the geometry instead.",
    ...factors.map((f, i) => `-- motor ${i + 1}: ${motors[i].angleDeg} deg, ${motors[i].spin.toUpperCase()}, test order ${f.testOrder}`),
    ...factors.map((f, i) => `MotorsMatrix:add_motor_raw(${i}, ${f.roll}, ${f.pitch}, ${f.yaw}, ${f.testOrder})`),
    `assert(MotorsMatrix:init(${factors.length}), "Failed to init MotorsMatrix")`,
    `motors:set_frame_string("${safeName}")`,
    "",
  ];
  return lines.join("\n");
}

/** A regular pentagon, front motor on the nose. Not SITL-verified (SITL has no 5-motor physics model); adjust to the real frame. */
export const DEFAULT_PENTA_GEOMETRY: MotorGeometry[] = [
  { angleDeg: 0, spin: "cw", testOrder: 1 },
  { angleDeg: 72, spin: "ccw", testOrder: 2 },
  { angleDeg: 144, spin: "cw", testOrder: 3 },
  { angleDeg: -144, spin: "ccw", testOrder: 4 },
  { angleDeg: -72, spin: "cw", testOrder: 5 },
];

// ---------------------------------------------------------------------------
// Profiles the app may apply (disarmed only, see server/routes/mavlinkConfig.ts).

export interface AirframeProfile {
  name: string;
  firmware: "ArduCopter";
  motors: number;
  params: Record<string, number>;
  /** Present for scripting-matrix frames: the script must be on the flight controller before the reboot. */
  motorMatrix?: { geometry: MotorGeometry[]; scriptName: string };
  motorLossTolerant: boolean;
  notes: string[];
}

const RECHECK = "After the reboot: run the motor test and confirm each motor's position and spin direction before flight.";

export const AIRFRAME_PROFILES: Record<string, AirframeProfile> = {
  tri: {
    name: "Tricopter (3 motors + tail servo)", firmware: "ArduCopter", motors: 3,
    params: { FRAME_CLASS: FRAME_CLASS.TRI, FRAME_TYPE: 0 },
    motorLossTolerant: false,
    notes: [
      "Motors on outputs 1, 2 and 4; tail servo on the output set to Motor7 (SERVO7_FUNCTION 39 by default).",
      "Set the tail servo direction (SERVO7_REVERSED) and travel (MOT_YAW_SV_ANGLE) for your servo.",
      "A tricopter cannot keep flying with a motor out.",
      RECHECK,
    ],
  },
  quad_x: {
    name: "Quadcopter X", firmware: "ArduCopter", motors: 4,
    params: { FRAME_CLASS: FRAME_CLASS.QUAD, FRAME_TYPE: 1 }, motorLossTolerant: false,
    notes: ["A quadcopter cannot keep flying with a motor out.", RECHECK],
  },
  quad_plus: {
    name: "Quadcopter +", firmware: "ArduCopter", motors: 4,
    params: { FRAME_CLASS: FRAME_CLASS.QUAD, FRAME_TYPE: 0 }, motorLossTolerant: false,
    notes: ["A quadcopter cannot keep flying with a motor out.", RECHECK],
  },
  quad_h: {
    name: "Quadcopter H", firmware: "ArduCopter", motors: 4,
    params: { FRAME_CLASS: FRAME_CLASS.QUAD, FRAME_TYPE: 3 }, motorLossTolerant: false,
    notes: ["Same positions as X with reversed spin directions.", RECHECK],
  },
  penta: {
    name: "Pentacopter (5 motors, scripting matrix)", firmware: "ArduCopter", motors: 5,
    params: { FRAME_CLASS: FRAME_CLASS.SCRIPTING_MATRIX, FRAME_TYPE: 0, SCR_ENABLE: 1 },
    motorMatrix: { geometry: DEFAULT_PENTA_GEOMETRY, scriptName: MOTOR_MATRIX_SCRIPT_NAME },
    motorLossTolerant: false,
    notes: [
      "ArduPilot has no built-in 5-motor frame: the motor matrix is a Lua script uploaded to the flight controller (MAVFTP) before the reboot.",
      "The default geometry is a regular pentagon; send your frame's motor angles and spin directions as `geometry` to match the real airframe.",
      "Motors 1-5 on the outputs set to Motor1..Motor5 (SERVO1..5_FUNCTION 33..37 by default).",
      "ArduPilot's motor-loss compensation needs 6+ motors; a pentacopter has no designed motor-out margin.",
      RECHECK,
    ],
  },
  hexa_x: {
    name: "Hexacopter X", firmware: "ArduCopter", motors: 6,
    params: { FRAME_CLASS: FRAME_CLASS.HEXA, FRAME_TYPE: 1 }, motorLossTolerant: true,
    notes: ["Can keep attitude with one motor out (reduced yaw and thrust margin): land as soon as practical.", RECHECK],
  },
  hexa_plus: {
    name: "Hexacopter +", firmware: "ArduCopter", motors: 6,
    params: { FRAME_CLASS: FRAME_CLASS.HEXA, FRAME_TYPE: 0 }, motorLossTolerant: true,
    notes: ["Can keep attitude with one motor out (reduced yaw and thrust margin): land as soon as practical.", RECHECK],
  },
  y6: {
    name: "Y6 (coaxial tri, 6 motors)", firmware: "ArduCopter", motors: 6,
    params: { FRAME_CLASS: FRAME_CLASS.Y6, FRAME_TYPE: 0 }, motorLossTolerant: true,
    notes: ["ArduPilot's default Y6 motor order.", RECHECK],
  },
  y6b: {
    name: "Y6B (coaxial tri, top props CW)", firmware: "ArduCopter", motors: 6,
    params: { FRAME_CLASS: FRAME_CLASS.Y6, FRAME_TYPE: 10 }, motorLossTolerant: true,
    notes: [RECHECK],
  },
  octa_x: {
    name: "Octocopter X", firmware: "ArduCopter", motors: 8,
    params: { FRAME_CLASS: FRAME_CLASS.OCTA, FRAME_TYPE: 1 }, motorLossTolerant: true,
    notes: ["Recommended for heavy lift; verify the ESC protocol on all channels.", RECHECK],
  },
  octa_plus: {
    name: "Octocopter +", firmware: "ArduCopter", motors: 8,
    params: { FRAME_CLASS: FRAME_CLASS.OCTA, FRAME_TYPE: 0 }, motorLossTolerant: true,
    notes: [RECHECK],
  },
};

/** Allowed ESC output protocols (MOT_PWM_TYPE @Values, AP_MotorsMulticopter.cpp). Applied only when asked: it depends on the ESCs, not the frame. */
export const ESC_PROTOCOLS: Record<string, number> = {
  normal: 0, oneshot: 1, oneshot125: 2, brushed: 3, dshot150: 4, dshot300: 5, dshot600: 6, dshot1200: 7,
};

/** The motor count implied by a profile id, or null; used where only a manual guess exists (no flight controller). */
export function profileForMotorCount(count: number): string | null {
  return ({ 3: "tri", 4: "quad_x", 5: "penta", 6: "hexa_x", 8: "octa_x" } as Record<number, string>)[count] ?? null;
}
