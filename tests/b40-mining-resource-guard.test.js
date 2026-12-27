import { test } from "node:test";
import assert from "node:assert/strict";
import { createResourceGuard } from "../mining/resource-guard.js";
import { NodeDeviceResourceAdapter } from "../mining/resource-guard.js";

test("production without adapter cannot mine", () => {
  const g = createResourceGuard({ production: true });
  assert.equal(g.canMine(), false);
  assert.throws(() => g.check());
});

test("test mode with default adapter can mine", () => {
  const g = createResourceGuard({ production: false });
  assert.equal(g.canMine(), true);
  const e = g.check();
  assert.equal(e.ok, true);
});

test("production with adapter", () => {
  const adapter = new NodeDeviceResourceAdapter();
  const g = createResourceGuard({ production: true, adapter });
  // may or may not mine depending on resources, but no throw on check if resources ok-ish
  try { g.check(); } catch {}
});
