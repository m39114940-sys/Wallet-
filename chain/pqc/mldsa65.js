// ML-DSA-65 (FIPS 204) — self-contained implementation for SmartNode.
// No external dependencies: only node:crypto for SHAKE128/SHAKE256.
// Scope: pure (non-pre-hash) mode, external interface, single context per call.

import { createHash, randomBytes } from "node:crypto";

export const ML_DSA_65 = Object.freeze({
  algorithm: "ml-dsa-65",
  standard: "FIPS 204",
  parameterSet: "ML-DSA-65",
  n: 256, k: 6, l: 5, eta: 4, tau: 49, beta: 196,
  gamma1: 1 << 19, gamma2: (8380417 - 1) / 32, omega: 55, d: 13,
  publicKeyBytes: 1952, secretKeyBytes: 4032, signatureBytes: 3309, seedBytes: 32,
  contextBytes: 255,
});

const Q = 8380417;
const N = 256, K = 6, L = 5;
const ETA = 4, TAU = 49, BETA = TAU * ETA;
const GAMMA1 = 1 << 19, GAMMA2 = (Q - 1) / 32, OMEGA = 55, D = 13;
const CTILDE_BYTES = 48;
const PK_BYTES = 1952, SK_BYTES = 4032, SIG_BYTES = 3309;
const POLY_T1_BYTES = 320, POLY_T0_BYTES = 416, POLY_ETA_BYTES = 128, POLY_Z_BYTES = 640, POLY_W1_BYTES = 128;
const ROOT_OF_UNITY = 1753;

function fail(message) {
  throw new Error(`ML-DSA-65: ${message}`);
}

function modq(x) {
  const r = x % Q;
  return r < 0 ? r + Q : r;
}

function mul(a, b) {
  return (a * b) % Q;
}

// Centered representative in (-q/2, q/2].
function centered(x) {
  const r = modq(x);
  return r > (Q - 1) / 2 ? r - Q : r;
}

function modpow(base, exponent) {
  let result = 1;
  let b = base % Q;
  let e = exponent;
  while (e > 0) {
    if (e & 1) result = (result * b) % Q;
    b = (b * b) % Q;
    e >>= 1;
  }
  return result;
}

const N_INV = modpow(N, Q - 2);

const ZETAS = new Int32Array(N);
for (let i = 1; i < N; i++) {
  let reversed = 0;
  for (let bit = 0; bit < 8; bit++) reversed |= ((i >> bit) & 1) << (7 - bit);
  ZETAS[i] = modpow(ROOT_OF_UNITY, reversed);
}

function ntt(a) {
  let k = 0;
  for (let len = 128; len > 0; len >>= 1) {
    for (let start = 0; start < N; start += 2 * len) {
      k++;
      const zeta = ZETAS[k];
      for (let j = start; j < start + len; j++) {
        const t = mul(zeta, a[j + len]);
        a[j + len] = modq(a[j] - t);
        a[j] = modq(a[j] + t);
      }
    }
  }
  return a;
}

function invntt(a) {
  let k = N;
  for (let len = 1; len < N; len <<= 1) {
    for (let start = 0; start < N; start += 2 * len) {
      k--;
      const zeta = modq(Q - ZETAS[k]);
      for (let j = start; j < start + len; j++) {
        const t = a[j];
        a[j] = modq(t + a[j + len]);
        a[j + len] = mul(zeta, modq(t - a[j + len]));
      }
    }
  }
  for (let i = 0; i < N; i++) a[i] = mul(a[i], N_INV);
  return a;
}

function concat(...parts) {
  let length = 0;
  for (const part of parts) length += part.length;
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function u16le(value) {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff) fail("invalid 16-bit nonce");
  return Uint8Array.from([value & 0xff, (value >> 8) & 0xff]);
}

function shake128(bytes, outputLength) {
  return new Uint8Array(createHash("shake128", { outputLength }).update(bytes).digest());
}

function shake256(...chunks) {
  const outputLength = chunks.pop();
  const hash = createHash("shake256", { outputLength });
  for (const chunk of chunks) hash.update(chunk);
  return new Uint8Array(hash.digest());
}

// LSB-first contiguous bit packing, as specified by FIPS 204 section 7.
function packBits(values, bits) {
  const mask = (1n << BigInt(bits)) - 1n;
  let acc = 0n;
  let accBits = 0;
  const out = [];
  for (const value of values) {
    const v = BigInt(value);
    if (v < 0n || v > mask) fail("value out of packing range");
    acc |= v << BigInt(accBits);
    accBits += bits;
    while (accBits >= 8) {
      out.push(Number(acc & 0xffn));
      acc >>= 8n;
      accBits -= 8;
    }
  }
  if (accBits > 0) out.push(Number(acc & 0xffn));
  return Uint8Array.from(out);
}

function unpackBits(bytes, count, bits) {
  const mask = (1n << BigInt(bits)) - 1n;
  const out = new Int32Array(count);
  let acc = 0n;
  let accBits = 0;
  let pos = 0;
  for (let i = 0; i < count; i++) {
    while (accBits < bits) {
      if (pos >= bytes.length) fail("truncated coefficient encoding");
      acc |= BigInt(bytes[pos++]) << BigInt(accBits);
      accBits += 8;
    }
    out[i] = Number(acc & mask);
    acc >>= BigInt(bits);
    accBits -= bits;
  }
  return out;
}

function expandA(rho) {
  const matrix = [];
  for (let r = 0; r < K; r++) {
    const row = [];
    for (let c = 0; c < L; c++) row.push(rejNttPoly(concat(rho, Uint8Array.from([c, r]))));
    matrix.push(row);
  }
  return matrix;
}

function rejNttPoly(seed) {
  const stream = shake128(seed, 840);
  const poly = new Int32Array(N);
  let index = 0;
  for (let pos = 0; pos + 3 <= stream.length && index < N; pos += 3) {
    const value = (stream[pos] | (stream[pos + 1] << 8) | (stream[pos + 2] << 16)) & 0x7fffff;
    if (value < Q) poly[index++] = value;
  }
  if (index < N) fail("ExpandA rejected too many candidates");
  // FIPS 204 ExpandA returns A-hat directly: sampled values are NTT-domain coefficients.
  return poly;
}

function rejBoundedPoly(seed) {
  const stream = shake256(seed, 512);
  const poly = new Int32Array(N);
  let index = 0;
  for (let pos = 0; pos < stream.length && index < N; pos++) {
    const low = stream[pos] & 0x0f;
    if (low < 2 * ETA + 1) poly[index++] = ETA - low;
    if (index >= N) break;
    const high = stream[pos] >> 4;
    if (high < 2 * ETA + 1) poly[index++] = ETA - high;
  }
  if (index < N) fail("ExpandS rejected too many candidates");
  return poly;
}

function expandS(rhoPrime) {
  const s1 = [];
  for (let i = 0; i < L; i++) s1.push(rejBoundedPoly(concat(rhoPrime, u16le(i))));
  const s2 = [];
  for (let i = 0; i < K; i++) s2.push(rejBoundedPoly(concat(rhoPrime, u16le(L + i))));
  return { s1, s2 };
}

function expandMask(rhoDoublePrime, kappa) {
  const y = [];
  for (let i = 0; i < L; i++) {
    const stream = shake256(concat(rhoDoublePrime, u16le(kappa + i)), POLY_Z_BYTES);
    const poly = new Int32Array(N);
    const packed = unpackBits(stream, N, 20);
    for (let j = 0; j < N; j++) poly[j] = GAMMA1 - packed[j];
    y.push(poly);
  }
  return y;
}

function sampleInBall(seed) {
  const stream = shake256(seed, 512);
  const poly = new Int32Array(N);
  let signBits = 0n;
  for (let i = 0; i < 8; i++) signBits |= BigInt(stream[i]) << BigInt(8 * i);
  let pos = 8;
  for (let i = N - TAU; i < N; i++) {
    let j;
    do {
      if (pos >= stream.length) fail("SampleInBall stream exhausted");
      j = stream[pos++];
    } while (j > i);
    poly[i] = poly[j];
    poly[j] = 1 - 2 * Number(signBits & 1n);
    signBits >>= 1n;
  }
  return poly;
}

function power2Round(a) {
  const a1 = (a + (1 << (D - 1)) - 1) >> D;
  return [a1, a - (a1 << D)];
}

function decompose(a) {
  let a1 = (a + 127) >> 7;
  a1 = (a1 * 1025 + (1 << 21)) >> 22;
  a1 &= 15;
  let a0 = a - a1 * 2 * GAMMA2;
  a0 -= ((((Q - 1) / 2 - a0) >> 31) & Q);
  return [a1, a0];
}

function highBits(a) {
  return decompose(a)[0];
}

function lowBits(a) {
  return decompose(a)[1];
}

function makeHint(z, r) {
  return highBits(modq(r + z)) !== highBits(modq(r)) ? 1 : 0;
}

function useHint(hint, r) {
  const [a1, a0] = decompose(modq(r));
  if (hint === 0) return a1;
  const m = (Q - 1) / (2 * GAMMA2);
  return a0 > 0 ? (a1 + 1) % m : (a1 - 1 + m) % m;
}

function polyMul(a, b) {
  const x = Int32Array.from(a, (v) => modq(v));
  const y = Int32Array.from(b, (v) => modq(v));
  ntt(x);
  ntt(y);
  const z = new Int32Array(N);
  for (let i = 0; i < N; i++) z[i] = mul(x[i], y[i]);
  return invntt(z);
}

function matVecMul(matrix, vector) {
  const vectorHat = vector.map((poly) => ntt(Int32Array.from(poly, (v) => modq(v))));
  const out = [];
  for (let r = 0; r < K; r++) {
    const acc = new Int32Array(N);
    for (let c = 0; c < L; c++) {
      const row = matrix[r][c];
      const col = vectorHat[c];
      for (let i = 0; i < N; i++) acc[i] = modq(acc[i] + mul(row[i], col[i]));
    }
    out.push(invntt(acc));
  }
  return out;
}

function infinityNorm(poly) {
  let max = 0;
  for (let i = 0; i < N; i++) {
    const value = Math.abs(centered(poly[i]));
    if (value > max) max = value;
  }
  return max;
}

function packPublicKey(rho, t1) {
  const parts = [rho];
  for (const poly of t1) parts.push(packBits(poly, 10));
  return concat(...parts);
}

function unpackPublicKey(publicKey) {
  if (!(publicKey instanceof Uint8Array) || publicKey.length !== PK_BYTES) fail("public key must be 1952 bytes");
  const rho = publicKey.slice(0, 32);
  const t1 = [];
  for (let i = 0; i < K; i++) {
    const offset = 32 + i * POLY_T1_BYTES;
    t1.push(unpackBits(publicKey.subarray(offset, offset + POLY_T1_BYTES), N, 10));
  }
  return { rho, t1 };
}

function packSecretKey(rho, key, tr, s1, s2, t0) {
  const parts = [rho, key, tr];
  for (const poly of s1) parts.push(packBits(Array.from(poly, (v) => ETA - v), 4));
  for (const poly of s2) parts.push(packBits(Array.from(poly, (v) => ETA - v), 4));
  for (const poly of t0) parts.push(packBits(Array.from(poly, (v) => (1 << (D - 1)) - v), 13));
  return concat(...parts);
}

function unpackSecretKey(secretKey) {
  if (!(secretKey instanceof Uint8Array) || secretKey.length !== SK_BYTES) fail("secret key must be 4032 bytes");
  const rho = secretKey.slice(0, 32);
  const key = secretKey.slice(32, 64);
  const tr = secretKey.slice(64, 128);
  let offset = 128;
  const s1 = [];
  for (let i = 0; i < L; i++) {
    s1.push(unpackBits(secretKey.subarray(offset, offset + POLY_ETA_BYTES), N, 4).map((v) => ETA - v));
    offset += POLY_ETA_BYTES;
  }
  const s2 = [];
  for (let i = 0; i < K; i++) {
    s2.push(unpackBits(secretKey.subarray(offset, offset + POLY_ETA_BYTES), N, 4).map((v) => ETA - v));
    offset += POLY_ETA_BYTES;
  }
  const t0 = [];
  for (let i = 0; i < K; i++) {
    t0.push(unpackBits(secretKey.subarray(offset, offset + POLY_T0_BYTES), N, 13).map((v) => (1 << (D - 1)) - v));
    offset += POLY_T0_BYTES;
  }
  return { rho, key, tr, s1, s2, t0 };
}

function packSignature(cTilde, z, hints) {
  const parts = [cTilde];
  for (const poly of z) parts.push(packBits(Array.from(poly, (v) => GAMMA1 - centered(v)), 20));
  const hintBytes = new Uint8Array(OMEGA + K);
  let index = 0;
  for (let i = 0; i < K; i++) {
    for (let j = 0; j < N; j++) {
      if (hints[i][j]) {
        if (index >= OMEGA) fail("too many hint bits");
        hintBytes[index++] = j;
      }
    }
    hintBytes[OMEGA + i] = index;
  }
  parts.push(hintBytes);
  return concat(...parts);
}

function unpackSignature(signature) {
  if (!(signature instanceof Uint8Array) || signature.length !== SIG_BYTES) fail("signature must be 3309 bytes");
  const cTilde = signature.slice(0, CTILDE_BYTES);
  const z = [];
  let offset = CTILDE_BYTES;
  for (let i = 0; i < L; i++) {
    z.push(unpackBits(signature.subarray(offset, offset + POLY_Z_BYTES), N, 20).map((v) => GAMMA1 - v));
    offset += POLY_Z_BYTES;
  }
  const hintBytes = signature.subarray(offset, offset + OMEGA + K);
  const hints = [];
  let previous = 0;
  for (let i = 0; i < K; i++) {
    const count = hintBytes[OMEGA + i];
    if (count < previous || count > OMEGA) fail("non-canonical hint encoding");
    const poly = new Int32Array(N);
    let last = -1;
    for (let j = previous; j < count; j++) {
      const position = hintBytes[j];
      if (position <= last) fail("hint positions must strictly increase");
      last = position;
      poly[position] = 1;
    }
    hints.push(poly);
    previous = count;
  }
  return { cTilde, z, hints };
}

function packW1(w1) {
  const parts = [];
  for (const poly of w1) parts.push(packBits(poly, 4));
  return concat(...parts);
}

function encodeMessage(message, context) {
  if (!(message instanceof Uint8Array)) fail("message must be a Uint8Array");
  const ctx = context ?? new Uint8Array(0);
  if (!(ctx instanceof Uint8Array) || ctx.length > 255) fail("context must be a Uint8Array of at most 255 bytes");
  // FIPS 204 external interface: 0x00 domain separator, then the context length, context, message.
  return concat(Uint8Array.from([0x00, ctx.length]), ctx, message);
}

export function keygen(seed) {
  if (!(seed instanceof Uint8Array) || seed.length !== 32) fail("seed must be 32 bytes");
  const expanded = shake256(seed, Uint8Array.from([K]), Uint8Array.from([L]), 128);
  const rho = expanded.slice(0, 32);
  const rhoPrime = expanded.slice(32, 96);
  const key = expanded.slice(96, 128);
  const matrix = expandA(rho);
  const { s1, s2 } = expandS(rhoPrime);
  const t = matVecMul(matrix, s1).map((poly, i) => {
    const out = new Int32Array(N);
    for (let j = 0; j < N; j++) out[j] = modq(poly[j] + s2[i][j]);
    return out;
  });
  const t1 = [];
  const t0 = [];
  for (const poly of t) {
    const high = new Int32Array(N);
    const low = new Int32Array(N);
    for (let j = 0; j < N; j++) {
      const [a1, a0] = power2Round(modq(poly[j]));
      high[j] = a1;
      low[j] = a0;
    }
    t1.push(high);
    t0.push(low);
  }
  const publicKey = packPublicKey(rho, t1);
  const tr = shake256(publicKey, 64);
  const secretKey = packSecretKey(rho, key, tr, s1, s2, t0);
  return { publicKey, secretKey };
}

export function sign(secretKey, message, options = {}) {
  const { rho, key, tr, s1, s2, t0 } = unpackSecretKey(secretKey);
  const encoded = encodeMessage(message, options.context);
  const randomness = options.randomness ?? new Uint8Array(randomBytes(32));
  if (!(randomness instanceof Uint8Array) || randomness.length !== 32) fail("randomness must be 32 bytes");
  const matrix = expandA(rho);
  const mu = shake256(tr, encoded, 64);
  const rhoDoublePrime = shake256(key, randomness, mu, 64);
  let kappa = 0;
  for (let attempt = 0; attempt < 1000; attempt++) {
    const y = expandMask(rhoDoublePrime, kappa);
    kappa += L;
    const w = matVecMul(matrix, y);
    const w1 = [];
    for (const poly of w) {
      const high = new Int32Array(N);
      for (let j = 0; j < N; j++) high[j] = highBits(poly[j]);
      w1.push(high);
    }
    const cTilde = shake256(mu, packW1(w1), CTILDE_BYTES);
    const c = sampleInBall(cTilde);
    const cs1 = s1.map((poly) => polyMul(c, poly));
    const cs2 = s2.map((poly) => polyMul(c, poly));
    const ct0 = t0.map((poly) => polyMul(c, poly));
    const z = [];
    let rejected = false;
    for (let i = 0; i < L; i++) {
      const out = new Int32Array(N);
      for (let j = 0; j < N; j++) out[j] = modq(y[i][j] + cs1[i][j]);
      if (infinityNorm(out) >= GAMMA1 - BETA) {
        rejected = true;
        break;
      }
      z.push(out);
    }
    if (rejected) continue;
    const r0 = [];
    for (let i = 0; i < K; i++) {
      const out = new Int32Array(N);
      for (let j = 0; j < N; j++) out[j] = lowBits(modq(w[i][j] - cs2[i][j]));
      if (infinityNorm(out) >= GAMMA2 - BETA) {
        rejected = true;
        break;
      }
      r0.push(out);
    }
    if (rejected) continue;
    let hintWeight = 0;
    const hints = [];
    for (let i = 0; i < K; i++) {
      if (infinityNorm(ct0[i]) >= GAMMA2) {
        rejected = true;
        break;
      }
      const poly = new Int32Array(N);
      for (let j = 0; j < N; j++) {
        const hint = makeHint(-ct0[i][j], modq(w[i][j] - cs2[i][j]) + ct0[i][j]);
        poly[j] = hint;
        hintWeight += hint;
      }
      hints.push(poly);
    }
    if (rejected || hintWeight > OMEGA) continue;
    return packSignature(cTilde, z, hints);
  }
  fail("signing did not converge within the iteration bound");
}

export function verify(publicKey, message, signature, options = {}) {
  if (!(publicKey instanceof Uint8Array) || publicKey.length !== PK_BYTES) return false;
  if (!(signature instanceof Uint8Array) || signature.length !== SIG_BYTES) return false;
  let encoded;
  try {
    encoded = encodeMessage(message, options.context);
  } catch {
    return false;
  }
  const { rho, t1 } = unpackPublicKey(publicKey);
  let cTilde, z, hints;
  try {
    ({ cTilde, z, hints } = unpackSignature(signature));
  } catch {
    return false;
  }
  const matrix = expandA(rho);
  const tr = shake256(publicKey, 64);
  const mu = shake256(tr, encoded, 64);
  const c = sampleInBall(cTilde);
  const scaledT1 = t1.map((poly) => {
    const out = new Int32Array(N);
    for (let j = 0; j < N; j++) out[j] = modq(poly[j] * (1 << D));
    return out;
  });
  const az = matVecMul(matrix, z);
  const ct1 = scaledT1.map((poly) => polyMul(c, poly));
  const w1 = [];
  for (let i = 0; i < K; i++) {
    const poly = new Int32Array(N);
    for (let j = 0; j < N; j++) poly[j] = useHint(hints[i][j], modq(az[i][j] - ct1[i][j]));
    w1.push(poly);
  }
  const computedCTilde = shake256(mu, packW1(w1), CTILDE_BYTES);
  let cTildeDiff = 0;
  for (let i = 0; i < CTILDE_BYTES; i++) cTildeDiff |= computedCTilde[i] ^ cTilde[i];
  if (cTildeDiff !== 0) return false;
  for (const poly of z) if (infinityNorm(poly) >= GAMMA1 - BETA) return false;
  return true;
}
