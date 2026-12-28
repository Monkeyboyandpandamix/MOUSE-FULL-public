/**
 * Pan limits for the zoomed camera image (VideoFeed). The image may move at
 * most (zoom - 1) * 100 px each way, the same limit the mouse drag uses.
 */
export function maxPan(zoom: number): number {
  return Math.max(0, (zoom - 1) * 100);
}

export function clampPan(value: number, zoom: number): number {
  const m = maxPan(zoom);
  return Math.max(-m, Math.min(m, value));
}

/**
 * The pan after an arrow key (WCAG 2.1.1, keyboard alternative to dragging).
 * An arrow moves the *view* that way, so the image moves the other way:
 * ArrowRight shows more of the right-hand side. `move` comes from arrowKeyMove.
 */
export function panWithKey(
  pan: { x: number; y: number },
  zoom: number,
  move: { dx: number; dy: number } | "reset",
): { x: number; y: number } {
  if (move === "reset" || zoom <= 1) return { x: 0, y: 0 };
  return { x: clampPan(pan.x - move.dx, zoom), y: clampPan(pan.y - move.dy, zoom) };
}
