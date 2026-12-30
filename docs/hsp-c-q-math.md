# HSP-C / HSP-Q — Phase A Mathematical Review (research only)

## 1. Attacker model
- Channels: authenticated classical channel, optional quantum channel, peer-to-peer network.
- Capabilities: intercept, replay, reorder, drop, inject, downgrade attempt, rollback state restore.
- Source/detector errors: modeled as classical error rate; quantum source/detector imperfections are not physical in this repo.

## 2. Information uncertainty
- BB84 ideal relation (simplified): H(Z|E) + H(X|E) >= 1 under stated assumptions.
- This is an information-theoretic bound for the specified model. It is not a proof of full QKD security here.

## 3. QBER threshold
- Q_secure is deployment- and device-dependent. No single universal constant is claimed.
- Intercept-resend (random basis) yields theoretical QBER = 1/2 * 1/2 = 25%.
- Accept only if observed QBER <= Q_secure; otherwise abort and discard key.

## 4. Key composition
K_final = HKDF(K_Q || K_P, Salt, Context)
- K_Q: quantum-derived key (or absent).
- K_P: ML-KEM-768 derived key.
- Unambiguous encoding: concatenate fixed-length contributions; domain separation via Context/Salt.
- Security relies on at least one contribution being secret and HKDF being a PRF. This is an assumption, not a proof of full protocol security.

## 5. Open assumptions
- Physical quantum channel not implemented; simulation only.
- Real device imperfections not modeled.
- Independent monotonic anchor required for rollback protection in production.