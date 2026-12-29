# Unified stress runner

`scripts/stress-runner.mjs` runs the heavy consensus/network tests repeatedly and summarizes results.

## Usage
```sh
node scripts/stress-runner.mjs          # full mode
node scripts/stress-runner.mjs --ci     # reduced CI mode
```

## What it measures
- `tests/long-outage-load.test.js`: 30 rounds in full mode, 2 in CI mode.
- `tests/lossy.test.js`: 15 rounds in full mode, 1 in CI mode.
- `tests/hybrid-network.test.js`: 15 rounds in full mode, 1 in CI mode.
- Per-round pass/fail, exit code, signal, and duration.
- Summary plus JSON evidence in `evidence/stress-runner-<timestamp>.json`.

## CI
The `stress-runner` job runs `node scripts/stress-runner.mjs --ci` with a 45 minute timeout.
