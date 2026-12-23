import { test } from "node:test";
import assert from "node:assert/strict";
import { InMemoryKeyProvider, createKeyProvider, KeyProviderError } from "../node/key-provider.js";

test("in-memory provider signs and health", async () => {
  const kp = new InMemoryKeyProvider(new Uint8Array([1,2,3]), "pk");
  assert.equal(kp.publicKey, "pk");
  const sig = await kp.sign(new Uint8Array([10,20]));
  assert.equal(sig.length, 2);
  assert.deepEqual(await kp.health(), { ok: true, detail: "in-memory" });
});

test("external provider fails closed when unavailable", () => {
  const kp = createKeyProvider("external", { command: "/nonexistent/binary" });
  assert.throws(() => kp.publicKey);
  const h = kp.health();
  assert.equal(h.ok, false);
});

test("local-file provider missing file", () => {
  const kp = createKeyProvider("local-file", { path: "/tmp/no-such-key-file" });
  const h = kp.health();
  assert.equal(h.ok, false);
});

test("unknown type throws", () => {
  assert.throws(() => createKeyProvider("bogus", {}), KeyProviderError);
});
