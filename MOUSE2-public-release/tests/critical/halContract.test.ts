/**
 * Runs the vehicle adapter contract (halContractSuite.ts) against:
 * - the fake adapter as an ArduPilot vehicle and as a PX4 vehicle;
 * - the real pymavlink bridge adapter: the offline part always, the vehicle
 *   part when MOUSE_SITL_CONNECTION points at ArduPilot or PX4 SITL (PYTHON_PATH
 *   must then name a Python with pymavlink). Never point it at real hardware.
 *
 * The fake's mission validation is the bridge's own offline `validate`, so
 * both adapters judge mission content with the same code.
 */
import { BridgeVehicleAdapter } from "../../server/hal/bridgeAdapter";
import { FakeVehicleAdapter } from "../../server/hal/fakeAdapter";
import { PYTHON_EXEC, SCRIPTS_DIR } from "../../server/pythonEnv";
import { adapterContract } from "./halContractSuite";

const bridge = () => new BridgeVehicleAdapter({ pythonExec: PYTHON_EXEC, scriptsDir: SCRIPTS_DIR });
const validator = bridge();
// The ArduPilot fake answers AUTOPILOT_VERSION and has frame parameters; the
// PX4 fake does neither, so both the reported and the missing paths run.
const fake = (autopilot: "ardupilot" | "px4") => () =>
  new FakeVehicleAdapter({
    autopilot,
    params: autopilot === "ardupilot" ? { FENCE_MARGIN: 2, FRAME_CLASS: 1, FRAME_TYPE: 1, SERVO1_FUNCTION: 33 } : { NAV_ACC_RAD: 10 },
    autopilotVersion: autopilot === "ardupilot" ? { version: "4.7.3", capabilities: 64495 } : null,
    validator: (w, ap) => validator.validateMission(w, ap),
  });

// A local port nothing listens on: a well-formed link with no vehicle behind it.
const UNREACHABLE = "udpout:127.0.0.1:14999";

adapterContract({ name: "fake (ArduPilot)", make: fake("ardupilot"), vehicle: "tcp:127.0.0.1:5760", unreachable: UNREACHABLE, timeoutS: 5, setupWrites: true });
adapterContract({ name: "fake (PX4)", make: fake("px4"), vehicle: "tcp:127.0.0.1:5760", unreachable: UNREACHABLE, timeoutS: 5, setupWrites: true });
adapterContract({
  name: "pymavlink bridges",
  make: bridge,
  vehicle: process.env.MOUSE_SITL_CONNECTION || null,
  unreachable: UNREACHABLE,
  timeoutS: 12,
});
