# Mining protocol v1 (open, no app required)

Anyone with the code and keys can build a miner. No specific app or store required.

## Flow
1. Hello: miner connects to a node.
2. Job template: node sends job (id, target, template, difficulty).
3. Work submission: miner submits share (nonce, hash, jobId).
4. Share/proof format: { nonce, hash, jobId }.
5. Difficulty rules: target defines leading-zero requirement; retargets per epoch.
6. Reward attribution: node credits miner's key on valid share.

## SDK
mining/index.js exports validateShare, handleJob, isReplayed.

## Browser example
examples/mining-browser.html

## Browser mining demo (B39)

`examples/mining-browser.html` runs the real snn-pow-v1 double SHA-256 in the browser. Shared hash helper: `mining/browser-sha256.js`. Hash output matches `chain/pow.js` for the same header.
