import test from "node:test";
import assert from "node:assert/strict";
import { lipoPercentFromCellVoltage, lipoPercentFromPack, inferCellCount } from "../../client/src/lib/battery";

test("MATH-B2: LiPo curve endpoints, monotonic, interpolated", () => {
  assert.equal(lipoPercentFromCellVoltage(4.25), 100);
  assert.equal(lipoPercentFromCellVoltage(3.0), 0);
  assert.equal(lipoPercentFromCellVoltage(3.84), 50);
  let prev = -1;
  for (let v = 3.2; v <= 4.21; v += 0.01) {
    const p = lipoPercentFromCellVoltage(v);
    assert.ok(p >= prev - 1e-9, `monotonic at ${v.toFixed(2)}`);
    prev = p;
  }
  assert.ok(Number.isNaN(lipoPercentFromCellVoltage(NaN)));
});

test("MATH-B2: 3S/4S/6S packs are no longer read on a 4S scale", () => {
  assert.equal(lipoPercentFromPack(12.6, 3), 100, "full 3S was 0%");
  assert.equal(lipoPercentFromPack(16.8, 4), 100);
  assert.ok(lipoPercentFromPack(22.2, 6)! < 20, "nearly empty 6S was 100%");
  assert.equal(lipoPercentFromPack(16.8, 0), null);
  assert.equal(lipoPercentFromPack(16.8, null), null);
});

test("MATH-B2: cell count inferred from a charged or partly used pack", () => {
  assert.equal(inferCellCount(12.6), 3);
  assert.equal(inferCellCount(16.8), 4);
  assert.equal(inferCellCount(15.4), 4);
  assert.equal(inferCellCount(25.2), 6);
  assert.equal(inferCellCount(23.1), 6);
  assert.equal(inferCellCount(0), null);
});
