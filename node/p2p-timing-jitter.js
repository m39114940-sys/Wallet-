// Bounded timing helpers for anti-fingerprint P2P behaviour.
// Delays are always capped and never unbounded. Convergence is preserved by
// keeping intervals finite and retry counts bounded.

export const MAX_P2P_JITTER_MS = 250;
export const MAX_P2P_STAGGER_MS = 100;

export function boundedJitter(maxMs, seed = 0) {
  const bound = Number.isFinite(maxMs) && maxMs >= 0 ? Math.min(maxMs, MAX_P2P_JITTER_MS) : 0;
  if (bound === 0) return 0;
  const text = String(seed);
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash % (bound + 1);
}

export function staggeredDelay(index, maxMs = 50) {
  const safeIndex = Number.isSafeInteger(index) && index >= 0 ? index : 0;
  const bound = Number.isFinite(maxMs) && maxMs >= 0 ? Math.min(maxMs, MAX_P2P_STAGGER_MS) : 0;
  return Math.min(bound, safeIndex * 10);
}

export function jitteredRetryDelay(attempt, baseMs = 100, jitterMs = 50, seed = 0) {
  const safeAttempt = Number.isSafeInteger(attempt) && attempt >= 0 ? attempt : 0;
  const base = Number.isFinite(baseMs) && baseMs >= 0 ? baseMs : 100;
  const delay = base * (safeAttempt + 1);
  return delay + boundedJitter(jitterMs, `${seed}:${safeAttempt}`);
}

export default { boundedJitter, staggeredDelay, jitteredRetryDelay, MAX_P2P_JITTER_MS, MAX_P2P_STAGGER_MS };
