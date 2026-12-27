# Testnet Runbook

## Start
1. Validate config: `node -e "..."` or use `validateTestnetConfig`.
2. Ensure data dir empty or recovered.
3. Start node with testnet config (activation level 0).
4. Step up activation ladder only after preconditions.

## Upgrade
1. Stop node gracefully.
2. Backup data dir.
3. Replace binary.
4. Restart and recover.

## Rollback
1. Trigger kill-switch.
2. Step down activation level.
3. Restart from backup if needed.

## Emergency kill-switch
Call `triggerKillSwitch(reason)`; node forces level 0 immediately.
EOF
## B39 limited testnet

Launch with `node scripts/testnet-launch.mjs --nodes 4 --chain-id snn-testnet --fast`. Runs 4-7 validators in-process with smoke tests. Testnet chainId only; no Mainnet.
