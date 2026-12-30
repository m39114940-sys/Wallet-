# Hybrid Mining Payloads and Halving Accounting (B100)

## Hybrid payload envelope
- X25519 + ML-KEM-768 -> HKDF-SHA256 -> AES-256-GCM.
- AAD binds chainId, jobId, epoch, version. Tampering AAD fails decryption.
- Strict mode rejects plaintext (plain/classical/none suites).
- Old or unknown version rejected with clear error.
- Downgrade rejected with clear error.

## Halving accounting
- miningRewardAt boundaries: 299999 -> 100 SNN, 300000 -> 50 SNN, 599999 -> 50 SNN, 600000 -> 25 SNN.
- 100M supply cap never exceeded.
- Fee split 90/5/5 applied once per transaction.
- Ledger invariants: sum of miner balances equals issued rewards. Treasury + burn + validators + miners = distribution.

## Proposed values
All limits and reward values are existing v1.1 approved values. No new economics.