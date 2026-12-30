// HSP-Q research simulation only.
// This module simulates a BB84-like quantum key distribution exchange in software.
// It is NOT a physical quantum channel and does NOT provide real quantum security.
// No quantum hardware is used. All randomness is classical (seeded PRNG).

import crypto from "node:crypto";

export const HSP_Q_SIMULATION_ONLY = true;
export const HSP_Q_NOT_PHYSICAL_QUANTUM = true;

function mulberry32(seed) {
  let s = seed >>> 0;
  return () => {
    s |= 0; s = (s + 0x6D2B79F5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function simulateBB84(options = {}) {
  const signalCount = Number.isSafeInteger(options.signalCount) && options.signalCount > 0 ? options.signalCount : 10000;
  const seed = Number.isSafeInteger(options.seed) ? options.seed : 1;
  const errorRate = typeof options.errorRate === "number" ? options.errorRate : 0;
  const attacker = !!options.attacker; // intercept-resend
  const rng = mulberry32(seed);

  let sifted = 0;
  let mismatches = 0;
  for (let i = 0; i < signalCount; i++) {
    const aliceBit = rng() < 0.5 ? 0 : 1;
    const aliceBasis = rng() < 0.5 ? 0 : 1; // 0=Z,1=X
    let transmittedBit = aliceBit;
    let transmittedBasis = aliceBasis;
    if (attacker) {
      const eveBasis = rng() < 0.5 ? 0 : 1;
      let eveBit;
      if (eveBasis === aliceBasis) eveBit = aliceBit;
      else eveBit = rng() < 0.5 ? 0 : 1;
      transmittedBit = eveBit;
      transmittedBasis = eveBasis;
    }
    const bobBasis = rng() < 0.5 ? 0 : 1;
    // channel noise only if no attacker (attacker already perturbs)
    let bobBit;
    if (bobBasis === transmittedBasis) {
      bobBit = transmittedBit;
      if (!attacker && rng() < errorRate) bobBit ^= 1;
    } else {
      bobBit = rng() < 0.5 ? 0 : 1;
    }
    if (aliceBasis === bobBasis) {
      sifted++;
      if (aliceBit !== bobBit) mismatches++;
    }
  }
  const qber = sifted > 0 ? mismatches / sifted : 0;
  const theoretical = attacker ? 0.25 : errorRate;
  const threshold = typeof options.threshold === "number" ? options.threshold : 0.11;
  return {
    simulationOnly: true,
    physicalQuantum: false,
    signalCount,
    siftedCount: sifted,
    mismatchedCount: mismatches,
    qber,
    theoreticalQber: theoretical,
    accepted: qber <= threshold,
    aborted: qber > threshold,
    threshold,
  };
}

export function theoreticalInterceptResendQber() { return 0.25; }