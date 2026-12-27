# Phone Mining

## Resource policy
- Thresholds for temperature, battery, CPU and memory are configurable.
- Grace period and backoff are applied by the supervisor.
- Workers pause and resume with a saved checkpoint (height, nonce range, template hash).

## Resume
- A paused worker stores its checkpoint.
- Resume restores the same checkpoint.

## Real two-node mining example

Start a node:
```
node node/cli.js --data /tmp/snn-data --genesis /tmp/genesis.json --port 8080
```

Run the miner against it:
```
node tools/snn-miner.mjs --peers http://127.0.0.1:8080 --once
```

Expected output:
```
{"event":"share-accepted","peer":"http://127.0.0.1:8080","share":{...}}
```
