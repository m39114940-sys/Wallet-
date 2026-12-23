import { test } from "node:test";
import assert from "node:assert/strict";
import { parseJobResponse, buildShare } from "../mining/browser-core.js";

test("browser core parseJobResponse ok", () => {
  const r = parseJobResponse(JSON.stringify({ id: "j1" }));
  assert.equal(r.ok, true);
});

test("browser core parseJobResponse bad", () => {
  const r = parseJobResponse("{bad");
  assert.equal(r.ok, false);
});

test("browser core buildShare", () => {
  const share = buildShare({ id: "j1" }, "n", "0".repeat(64));
  assert.equal(share.jobId, "j1");
});
