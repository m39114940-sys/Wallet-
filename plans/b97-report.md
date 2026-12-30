# B97 Report — Stress and DDoS

## 1. Objective
Prove node resilience under hostile load with real hardening.

## 2. Files
- `node/p2p/attack-simulator.js`, `node/p2p/stress-guard.js`
- `scripts/stress-ddos.mjs`, `scripts/bench-stress.mjs`
- `tests/security/b97-stress.test.js`

## 3. Fixes
- Per-peer/global limits, oversized rejection, churn/eclipse detection, replay rejection, bounded queue.

## 4. Tests
- B97 targeted: 7/7 pass.
- Full suite: 2674 tests, 2670 pass, 0 fail, 4 skip.

## 5. Vulnerabilities
- Confirmed: boundary enforcement. Potential: production transport.

## 6. No feature breakage
- No Genesis/economics/mainnet/consensus changes.

## 7. Security checks
- fail-closed; simulation labeled.

## 8. Docs
- Audit + report + README + CHANGELOG.

## 9. Next
- Owner decision on defaults and production integration.