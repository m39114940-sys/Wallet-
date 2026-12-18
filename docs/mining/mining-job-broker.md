# Mining job broker

**Module:** `node/mining-job-broker.js`. **Tests:** `tests/mining-job-broker.test.js`.
**Reference:** issue #211.

## Why it exists

External miners and the node speak two different languages. The miner asks "what do I hash next",
the node knows "which job belongs to which peer, and how often that peer may ask". The broker is
the boundary between them, and it is deliberately kept outside consensus: no validator reads it, no
block is accepted because of it.

## What it enforces

- **Job to peer binding:** a job handed out for one peer cannot be claimed by another, so a peer
  cannot take over work it was not assigned.
- **Bounded outstanding work:** a peer holds a limited number of live jobs, which stops a client
  from filling node memory with job requests.
- **Rate limiting:** submissions are counted per peer over a window, so a flood is refused instead
  of being absorbed.
- **Stale job refusal:** a job that is no longer current is rejected rather than silently accepted
  against a newer tip.
- **No consensus authority:** a job identifier carries no weight in block acceptance. Removing the
  broker changes throughput, never correctness.

## Why it is separate from the validator path

The audit found the external mining path and the consensus path shared state. Keeping the broker
outside the validator and witness code means a flood, a bug or a crash here degrades mining
service without touching signing or block validity.

## What remains

- Wiring the broker into the node's HTTP surface and its shutdown path.
- Load tests at production concurrency, including the rate-limit boundary.
- Operator metrics: refusals by reason, live jobs per peer, and queue age.
