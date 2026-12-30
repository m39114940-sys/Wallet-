import { test } from "node:test";
import assert from "node:assert/strict";
import { ML_DSA_65, keygen, sign, verify } from "../../chain/pqc/mldsa65.js";

// B80 fixed a non-constant-time comparison in mldsa65 verify: the computed
// cTilde hash was compared with Array.prototype.some, which stops at the first
// mismatching byte. The comparison now runs over the full cTilde length with
// XOR accumulation. These tests pin the behaviour of that comparison path: a
// valid signature must verify, and a signature whose cTilde prefix (the first
// CTILDE_BYTES of the signature) is tampered must be rejected.

const seed = (fill) => new Uint8Array(32).fill(fill);
const message = new Uint8Array(32).fill(0x42);
const randomness = new Uint8Array(32).fill(7);

function fixture() {
  const pair = keygen(seed(1));
  const signature = sign(pair.secretKey, message, { randomness });
  return { pair, signature };
}

test("B80: verify accepts an untampered ML-DSA-65 signature", () => {
  const { pair, signature } = fixture();
  assert.equal(verify(pair.publicKey, message, signature), true);
});

test("B80: verify rejects a signature whose cTilde comparison fails at every byte", () => {
  const { pair, signature } = fixture();
  for (let index = 0; index < 48; index++) {
    const tampered = Uint8Array.from(signature);
    tampered[index] ^= 0x01;
    assert.equal(
      verify(pair.publicKey, message, tampered),
      false,
      `signature must be rejected when cTilde byte ${index} differs`,
    );
  }
});

test("B80: verify rejects a tampered signature even when only the last cTilde byte differs", () => {
  const { pair, signature } = fixture();
  const tampered = Uint8Array.from(signature);
  tampered[47] ^= 0x80;
  assert.equal(verify(pair.publicKey, message, tampered), false);
});

test("B80: verify rejects a signature of the wrong length", () => {
  const { pair, signature } = fixture();
  assert.equal(verify(pair.publicKey, message, signature.slice(0, ML_DSA_65.signatureBytes - 1)), false);
});
