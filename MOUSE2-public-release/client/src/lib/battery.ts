/**
 * MATH-B2: battery state of charge from pack voltage.
 *
 * Replaces a hard-coded linear 4S map (13.2–16.8 V), which showed a 6S pack as
 * 100% until it was nearly empty and a 3S pack as 0% when full. The estimate is
 * per cell, using a typical LiPo resting-voltage curve. Voltage under load reads
 * low, so this is an approximation; the flight controller's own BATTERY_STATUS
 * percentage (`batteryPercent`) is always preferred when it is available.
 */

/** [volts per cell, percent], descending. Typical LiPo resting curve. */
export const LIPO_CURVE: ReadonlyArray<readonly [number, number]> = [
  [4.2, 100], [4.15, 95], [4.11, 90], [4.08, 85], [4.02, 80], [3.98, 75], [3.95, 70],
  [3.91, 65], [3.87, 60], [3.85, 55], [3.84, 50], [3.82, 45], [3.8, 40], [3.79, 35],
  [3.77, 30], [3.75, 25], [3.73, 20], [3.71, 15], [3.69, 10], [3.61, 5], [3.27, 0],
];

export const MIN_CELLS = 1;
export const MAX_CELLS = 14;

/** Percent (0..100) for one cell's voltage, by linear interpolation of LIPO_CURVE. */
export function lipoPercentFromCellVoltage(v: number): number {
  if (!Number.isFinite(v)) return NaN;
  if (v >= LIPO_CURVE[0][0]) return 100;
  const last = LIPO_CURVE[LIPO_CURVE.length - 1];
  if (v <= last[0]) return 0;
  for (let i = 0; i < LIPO_CURVE.length - 1; i++) {
    const [vHi, pHi] = LIPO_CURVE[i];
    const [vLo, pLo] = LIPO_CURVE[i + 1];
    if (v <= vHi && v >= vLo) return pLo + ((v - vLo) / (vHi - vLo)) * (pHi - pLo);
  }
  return 0;
}

/**
 * Infer the series cell count from a pack voltage. Uses 4.25 V/cell as the
 * ceiling, so it is right for a charged or partly used pack (the usual case
 * when telemetry first arrives). Configure the count explicitly where possible.
 */
export function inferCellCount(packVoltage: number): number | null {
  if (!Number.isFinite(packVoltage) || packVoltage <= 0) return null;
  const n = Math.ceil(packVoltage / 4.25);
  return Math.min(MAX_CELLS, Math.max(MIN_CELLS, n));
}

export function lipoPercentFromPack(packVoltage: number, cells: number | null | undefined): number | null {
  const n = Number(cells);
  if (!Number.isFinite(packVoltage) || !Number.isInteger(n) || n < MIN_CELLS || n > MAX_CELLS) return null;
  return lipoPercentFromCellVoltage(packVoltage / n);
}
