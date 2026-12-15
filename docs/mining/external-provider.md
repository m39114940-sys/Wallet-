# External mining provider boundary

## Current integration

A proposer may be constructed with an optional `externalMiningProvider(job, { signal })` function. The provider is called from the normal `ChainNode.assemble()` path, before `Consensus.propose()` validates and signs the block.

The node:
1. Assembles and seals the candidate locally, including its transactions, evidence, timestamp, Merkle root, and optional state root.
2. Derives the required target from local chain history.
3. Creates a short-lived, immutable mining job committed to chain ID, height, parent hash, Merkle root, timestamp, target, and expiry.
4. Gives the provider only that job and an abort signal. The provider must return exactly `{ nonce }`; it cannot return a block, target, transaction list, or signature.
5. Validates the nonce through the durable node-local mining job registry and replay barrier.
6. Revalidates proof of work locally and attaches it to the original candidate.
7. Continues through the existing proposer validation, durable proposal-intent record, validator signature, and consensus gossip.

If the optional provider fails, returns malformed work, or times out, the node falls back to its existing local cooperative miner. If the node stops, the provider receives cancellation.

## Security boundaries

- The provider does not receive validator keys or validator TLS credentials.
- A miner cannot choose the target or alter any candidate-block field.
- A miner cannot sign proposals, vote, stake, join a committee, or submit a block directly to consensus.
- Existing validator mTLS is unchanged.
- No central mining coordinator is required by this adapter contract: each proposer node can attach its own provider implementation.
- No Genesis, consensus, reward, fee, issuance, or Mainnet parameter changes are made.

## Not yet implemented

This is an in-process provider interface, not a public miner network protocol. A separately operated phone or server still needs a transport adapter that obtains the immutable job, returns only a nonce, authenticates/rate-limits clients, enforces request bounds, and observes cancellation. That transport must use separate TLS identity/configuration and must not reuse validator mTLS credentials.

The durable replay store is node-local. It does not provide global at-most-once acceptance across independent proposer replicas. The proposer/consensus lifecycle and job expiry prevent stale candidate use on this node, but a future multi-node mining protocol needs an explicit distributed job ownership/acceptance rule.

## Provider contract

```js
async function externalMiningProvider(job, { signal }) {
  // Compute proof of work using job.chainId, job.height, job.parentHash,
  // job.merkleRoot, job.timestamp and job.target.
  // Stop work when signal.aborted becomes true.
  return { nonce: safeNonNegativeInteger };
}
```

The returned object must contain only the `nonce` field. The provider must not treat a job as authority to propose a block.
