/**
 * Browser APIs Radix components use and jsdom lacks: pointer capture and
 * scrollIntoView (Select), ResizeObserver (ScrollArea, Switch, Slider).
 * No-ops; they only let the components mount.
 */
export function installRadixShims(): void {
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.releasePointerCapture ??= () => {};
  Element.prototype.scrollIntoView ??= () => {};
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
}
