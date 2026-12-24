import { test } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isMainModule } from "../node/main-module.js";

test("recognizes an ESM entry module using its native absolute path", () => {
  const entry = resolve("tests/main-module.test.js");
  assert.equal(isMainModule(pathToFileURL(entry).href, entry), true);
});

test("does not recognize a different entry module", () => {
  const current = pathToFileURL(resolve("tests/main-module.test.js")).href;
  assert.equal(isMainModule(current, resolve("node/tools.js")), false);
});

test("returns false for missing or malformed entry arguments", () => {
  const current = pathToFileURL(resolve("tests/main-module.test.js")).href;
  assert.equal(isMainModule(current, undefined), false);
  assert.equal(isMainModule("not-a-file-url", resolve("tests/main-module.test.js")), false);
});
