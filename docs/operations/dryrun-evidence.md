# Dry-run evidence (B9)

- Status: PASS
- Chain: snn-dryrun
- Started: 2026-12-24T08:12:39.819Z
- Finished: 2026-12-24T08:12:41.013Z
- Duration ms: 1194
- Report hash (sha256): d922396651205124624ec943ed0d2bcc13017da8beb412a9f39862b99af287b2

## Steps

- PASS init-network
- PASS start-four-nodes
- PASS submit-transaction
- PASS wait-for-first-block
- PASS wait-for-tx-inclusion
- PASS restart-node-4
- PASS partition-heal-sync

## Nodes

- node-1: https://127.0.0.1:17687
- node-2: https://127.0.0.1:23300
- node-3: https://127.0.0.1:48384
- node-4: https://127.0.0.1:30883

## How to reproduce

```
npm run dryrun:testnet
```
