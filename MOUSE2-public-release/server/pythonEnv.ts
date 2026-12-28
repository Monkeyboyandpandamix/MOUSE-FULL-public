import { existsSync } from "fs";
import path from "path";

/**
 * The Python interpreter every bridge script runs with. PYTHON_PATH wins.
 * Otherwise: "python" on Windows (the python.org installer's name), and on
 * Linux/macOS the system /usr/bin/python3 when present, because on a Raspberry
 * Pi the hardware libraries (Adafruit, GPIO) are installed for the system
 * Python rather than a virtual environment; else "python3" from PATH.
 */
function defaultPython(): string {
  if (process.platform === "win32") return "python";
  return existsSync("/usr/bin/python3") ? "/usr/bin/python3" : "python3";
}

export const PYTHON_EXEC = process.env.PYTHON_PATH || defaultPython();

// Absolute path to the bridge scripts (the server runs with the app folder as cwd).
export const SCRIPTS_DIR = path.resolve(process.cwd(), "scripts");
