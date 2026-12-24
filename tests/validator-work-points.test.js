import { test } from "node:test";
import assert from "node:assert/strict";
import { workPointsFromCertificate, splitByWorkPoints, mergeWorkPoints, hasCountedHeight } from "../econ/validator-work-points.js";

test("work points from certificate", () => {
  const cert = { signatures: [{ validator: "v1" }, { validator: "v2" }, { validator: "v1" }] };
  const pts = workPointsFromCertificate(cert);
  assert.equal(pts.get("v1"), 1);
  assert.equal(pts.get("v2"), 1);
});

test("validator with no points gets zero", () => {
  const pts = new Map([["v1", 2]]);
  const split = splitByWorkPoints(1000n, pts);
  assert.equal(split.get("v2"), undefined);
  assert.equal(split.get("v1"), 1000n);
});

test("no double counting same height", () => {
  const pts = new Map([["v1", 1]]);
  let state = new Map();
  state = mergeWorkPoints(state, pts, 5);
  assert.equal(hasCountedHeight(state, 5), true);
  const before = state.get("v1");
  state = mergeWorkPoints(state, pts, 5);
  assert.equal(state.get("v1"), before);
});

test("split by work points sums", () => {
  const pts = new Map([["a", 1], ["b", 3]]);
  const split = splitByWorkPoints(100n, pts);
  let total = 0n;
  for (const v of split.values()) total += v;
  assert.equal(total, 100n);
});
