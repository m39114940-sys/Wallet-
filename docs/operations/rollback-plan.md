# Rollback Plan

1. Stop validators (`SIGTERM`).
2. Restore last verified chain snapshot from data dir.
3. Restart with previous binary.
4. Verify tip hash and balances.
5. Keep Mainnet disabled.
EOF