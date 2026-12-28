/**
 * Must be the first import of the client entry (RI-SEC9b).
 *
 * zod v4 probes for eval support with `new Function("")` the first time an
 * object schema is built, to decide whether to JIT-compile validators. Under
 * the app's CSP (no 'unsafe-eval') that probe is the only script-src violation
 * the production bundle produces. Validation results are identical either way;
 * jitless just skips the probe and the generated code.
 */
import { config } from "zod";

config({ jitless: true });
