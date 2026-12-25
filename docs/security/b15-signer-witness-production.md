# B15 signer Witness production boundary

## Scope
Closes signer Witness blockers #209 and #206 for the production signer path: first enrollment outside the journal rollback domain, and CAS on every journal transition.

## Operator enrollment ceremony
1. Provision an independently administered Witness service and its mTLS trust anchor.
2. Start the signer with `--initialize-signer-journal` only when the Witness reports `unenrolled`.
3. Submit an auditable approval token. The signer computes the canonical empty-journal digest and calls `enroll`.
4. Create the local journal only after a verified enrollment receipt.
5. Restart without `--initialize-signer-journal`; `attachWitness()` must report generation 0 and the matching digest.

## Recovery
- A missing, corrupt, or rolled-back local journal after enrollment halts signing with `SIGNER_JOURNAL_MISSING` or `SIGNER_WITNESS_JOURNAL_MISMATCH`.
- Never reset generation or anti-equivocation history.
- Restore from backup only on an isolated host with signing disabled.
- If the restored digest differs from the Witness digest, halt and preserve evidence.

## CAS ordering
`signOne()` persists the intent, advances the Witness with CAS, verifies the receipt or read-back, signs, persists the signature, then updates the Witness digest before returning the signature.
