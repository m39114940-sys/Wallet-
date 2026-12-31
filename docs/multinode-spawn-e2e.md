# Multinode Spawn E2E (B108)

## Spawn test
- `tests/integration/b108-multinode-spawn.test.js` spawns 3 real validator processes.
- Queries `/status` over HTTPS and checks tip hash equality.
- Soak: `scripts/b108-multinode-soak.mjs`.

## Not checked
- Fee/reward distribution across nodes (not verified in this run).
- Phone mining supervisor integration (service-level).
- Windows CI.