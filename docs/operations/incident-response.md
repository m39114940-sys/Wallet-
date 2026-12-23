# Incident Response — Stage 10

## Classification
- P1 (Critical): Chain halt, double-spend suspected, key compromise.
- P2 (High): Degraded finality, peer partition, mempool overflow.
- P3 (Medium): Single node down, metric anomaly.
- P4 (Low): Cosmetic, documentation.

## Roles
- On-call operator: acknowledges, triages, executes stop/restart.
- Validator operator: manages keys, slashing evidence.
- Security lead: key compromise, incident forensics.

## Stop / Restore
1. Stop node gracefully.
2. Backup data dir.
3. Restore from backup.
4. Verify height + tip hash.

## Permissions
- Only validator operator may touch keys.
- Only on-call may restart production nodes.

## Evidence
- Logs, metrics snapshot, chain height, tip hash.
