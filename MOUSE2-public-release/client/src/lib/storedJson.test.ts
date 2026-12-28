import { beforeEach, describe, expect, it } from "vitest";
import { readStoredObject, readStoredObjectList } from "./storedJson";

beforeEach(() => localStorage.clear());

describe("stored JSON readers", () => {
  it("a list reads as its object entries; anything else as the fallback", () => {
    localStorage.setItem("k", JSON.stringify([{ id: "map" }, null, 3, { id: "users" }]));
    expect(readStoredObjectList("k")).toEqual([{ id: "map" }, { id: "users" }]);
    for (const bad of ["null", "undefined", "{oops", JSON.stringify({ id: "map" }), "7"]) {
      localStorage.setItem("k", bad);
      expect(readStoredObjectList("k")).toEqual([]);
      expect(readStoredObjectList("k", [{ id: "default" }])).toEqual([{ id: "default" }]);
    }
    localStorage.removeItem("k");
    expect(readStoredObjectList("k")).toEqual([]);
  });

  it("an empty stored list stays empty (it is not the fallback)", () => {
    localStorage.setItem("k", "[]");
    expect(readStoredObjectList("k", [{ id: "default" }])).toEqual([]);
  });

  it("an object reads as itself; null, lists and corrupt text read as null", () => {
    localStorage.setItem("o", JSON.stringify({ a: 1 }));
    expect(readStoredObject("o")).toEqual({ a: 1 });
    for (const bad of ["null", "[1]", "{oops", "\"text\""]) {
      localStorage.setItem("o", bad);
      expect(readStoredObject("o")).toBeNull();
    }
  });
});
