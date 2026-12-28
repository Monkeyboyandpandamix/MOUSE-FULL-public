import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearStoredSelectedDrone, readStoredSelectedDrone, writeStoredSelectedDrone } from "./clientState";

describe("selected-drone store", () => {
  const events: unknown[] = [];
  const onSelected = (e: Event) => events.push((e as CustomEvent).detail);
  beforeEach(() => {
    localStorage.clear();
    events.length = 0;
    window.addEventListener("drone-selected", onSelected);
  });
  afterEach(() => window.removeEventListener("drone-selected", onSelected));

  it("announces a change once and ignores repeats", () => {
    writeStoredSelectedDrone({ id: "d1" });
    writeStoredSelectedDrone({ id: "d1" });
    clearStoredSelectedDrone();
    clearStoredSelectedDrone();
    expect(events).toEqual([{ id: "d1" }, null]);
    expect(readStoredSelectedDrone()).toBeNull();
  });

  it("does not loop when a listener re-selects on every event (home.tsx does)", () => {
    const reselect = vi.fn((e: Event) => {
      const d = (e as CustomEvent).detail;
      if (d) writeStoredSelectedDrone(d);
      else clearStoredSelectedDrone();
    });
    window.addEventListener("drone-selected", reselect);
    try {
      writeStoredSelectedDrone({ id: "d2" });
      clearStoredSelectedDrone();
    } finally {
      window.removeEventListener("drone-selected", reselect);
    }
    expect(reselect).toHaveBeenCalledTimes(2);
  });
});
