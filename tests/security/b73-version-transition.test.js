import { test } from "node:test";
import assert from "node:assert/strict";
import { validateProtocolVersion } from "../../node/tx-security.js";
import { createCryptoAbstraction } from "../../chain/pqc/crypto-abstraction.js";
import { signHybrid, verifyHybridSignature } from "../../chain/pqc/hybrid-signature.js";

test("B73 version: missing protocolVersion accepted (backward compat)", () => {
  const tx = { chainId: "c1", from: "a", to: "b", amount: "1", nonce: 0 };
  assert.doesNotThrow(() => validateProtocolVersion(tx, 1));
});

test("B73 version: newer protocolVersion rejected", () => {
  const tx = { chainId: "c1", protocolVersion: 2 };
  assert.throws(() => validateProtocolVersion(tx, 1), (e) => e.code === "TX_PROTOCOL_VERSION_MISMATCH");
});

test("B73 regression: disallowed algorithm rejected (no silent fallback)", () => {
  const c = createCryptoAbstraction();
  assert.throws(() => c.sign("rsa", new Uint8Array(32), new Uint8Array([1])), (e) => /CRYPTO_ALGORITHM|UNSUPPORTED/.test(e.code ?? e.message));
});

test("B73 regression: hybrid signing disabled by default (no fallback)", () => {
  const kp = {
    version: 2, suite: "ed25519+mldsa65",
    ed25519: { seed: new Uint8Array(32).fill(1), publicKey: new Uint8Array(32).fill(2) },
    mldsa65: { secretKey: new Uint8Array(4032).fill(3), publicKey: new Uint8Array(1952).fill(4) },
  };
  assert.throws(() => signHybrid(kp, new Uint8Array([1])), (e) => e.code === "HYBRID_SIGNATURE_DISABLED");
  assert.equal(verifyHybridSignature(new Uint8Array([1]), new Uint8Array(32).fill(2), new Uint8Array(1952).fill(4)), false);
});
