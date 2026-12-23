# الإجماع/Slashing/الاقتصاد — المرحلة 5 (الربط)

**النطاق:** ربط primitives مع مسارات main عبر facade feature-flagged (OFF افتراضياً)، end-to-end، crash/recovery، hardening، fuzz.

## الربط
- `node/stage5-integration.js`: ConsensusEconomicsIntegration. feature flags OFF. fail-closed.
- `node/consensus-finality.js`: persistence added (atomic write + backup + recovery).

## Hardening
- BigInt-safe persistence.
- Best-effort load on corrupt files; recovery via .bak.
- Bounded audit log (10k).
- Numeric bounds (MAX_TRANSFER), NaN/Infinity guards via bigint checks.

## ما لم يُفعل
- لا تفعيل شبكة، لا Genesis changes، لا real money.
