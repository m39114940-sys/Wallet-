# B110 Report — Reward Split Verification

## 1. Objective
Numeric verification of 90/5/5 fee split across real multi-node P2P blocks, phone mining supervisor wiring into real node path, reward safety on restart.

## 2. Files
- `node/chain-node.js`
- `tests/integration/b110-reward-split.test.js`
- `scripts/b110-reward-split-soak.mjs`
- `docs/reward-split-verification.md`
- `docs/AUDIT-2026-12-31-b110.md`
- `docs/README.md`, `CHANGELOG.md`
- `package.json` (0.22.41)

## 3. Tests
- B110 targeted: 3/3 pass.
- Soak: pass (heights 2/2/2, one root, treasury 100, validators 1800, burn 100).

## 4. Not checked
- Windows CI, real devices, Mainnet, reorg simulation beyond restart.