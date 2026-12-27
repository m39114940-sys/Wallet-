import { test } from "node:test";
import assert from "node:assert/strict";
import { verifyVersionedSignature, verifyHybridSignature } from "../../chain/pqc/hybrid-signature.js";

test("B49 crypto: unsupported signature version rejected (no downgrade)", () => {
  assert.throws(() => {
    verifyVersionedSignature({ version: 999, publicKey: new Uint8Array(32), signature: new Uint8Array(64), message: "m" });
  }, (e) => e.code === "UNSUPPORTED_SIGNATURE_VERSION");
});

test("B49 crypto: hybrid signature missing half returns false", () => {
  const ed = new Uint8Array(32);
  const ml = new Uint8Array(1952);
  const ok = verifyHybridSignature({}, ed, ml);
  assert.equal(ok, false);
});
