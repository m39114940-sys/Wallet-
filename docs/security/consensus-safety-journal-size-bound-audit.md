# Consensus safety journal bounded-read audit

Status: fail-closed availability hardening blocker (2026-12-12)

## Source evidence

At the reviewed PR head, `node/consensus-safety.js` imports `readBoundedFileDescriptor` and opens the journal with no-follow semantics, then verifies the opened descriptor matches the earlier regular-file identity. However, its read call is:

```js
readBoundedFileDescriptor(fd, opened.size, "CONSENSUS_SAFETY_JOURNAL", opened.size)
```

The helper allocates a buffer of `expectedBytes + 1`. Because `maxBytes` is supplied as the file's own observed size, this does not impose a configured upper bound. A very large but otherwise regular journal can therefore cause a correspondingly large allocation and process memory exhaustion before JSON/schema validation.

This differs from `node/validator-signer-journal.js`, which defines `MAX_SIGNER_JOURNAL_BYTES = 16 * 1024 * 1024` and checks the opened size against that constant before reading.

## Why an arbitrary cap is not safe to add

The consensus-safety journal retains proposal intents including block and polka evidence, plus vote history for the current height. The inspected validation path does not establish a protocol-wide maximum for all of those nested structures. Genesis block limits are not by themselves a complete bound for validator cardinality, polka encoding, or every retained safety-journal field.

Copying the signer's 16 MiB cap, choosing a convenient large number, or using the observed file size would each be unjustified:
- an arbitrary small cap can make a legitimate validator unable to restart safely;
- an arbitrary large cap still leaves avoidable memory-exhaustion exposure;
- the observed file size is not a bound at all.

## Required remediation sequence

1. Establish explicit protocol maxima for validator cardinality, block bytes/transactions, polka/validator proof size, and retained per-height vote/proposal evidence.
2. Derive and document a conservative maximum serialized consensus-safety journal size from those maxima, including schema overhead and encoding rules.
3. Enforce the same maxima when writing and loading; reject an oversized state before signing and preserve the original journal for operator recovery.
4. Check `opened.size` against the approved constant before allocating or reading. Use `readBoundedFileDescriptor(fd, MAX_CONSENSUS_SAFETY_JOURNAL_BYTES, ..., opened.size)`.
5. Add tests for exact maximum, maximum + 1, zero/truncated file, concurrent in-place growth/shrink, invalid UTF-8, oversized nested block/polka data, and no state publication after rejected loads.
6. Verify all node startup paths fail closed and cannot open signer/consensus signing endpoints after this rejection.

## Release gate

This audit does not set consensus or Genesis limits. Those are protocol decisions and require explicit review. Until an approved maximum is defined and enforced, the consensus-safety journal loader remains vulnerable to memory exhaustion from an oversized local journal. Do not describe bounded reads as fully closed across both durable safety journals.

## Follow-up implementation — 2026-12-12

The previously identified unbounded read was fixed in the same PR branch:
- `node/consensus-safety.js` now exports and enforces `MAX_CONSENSUS_SAFETY_JOURNAL_BYTES = 4,000,000` before reading and before writing.
- The bound is based on the existing 1,000,000-byte inbound peer request body cap in `node/node.js`: the durable state can retain one proposal intent and one lock, each carrying a block and polka received/handled through the bounded proposal message path. Four megabytes leaves room for both retained snapshots and journal metadata. The value is a local persistence resource bound, not a change to consensus rules or Genesis.
- Oversized and empty journals fail closed with `CONSENSUS_SAFETY_JOURNAL_SIZE_LIMIT`; the store does not publish partially parsed state.
- Writes exceeding the same bound are rejected before the temporary journal can replace the canonical file.
- Added regression coverage for oversized read rejection, no state publication, oversized write rejection, preservation of the previous canonical journal, and temporary-file cleanup in `tests/consensus-safety.test.js`.

The source and test changes are committed, but this environment has not executed the test suite. CI status for the resulting head must be checked before treating the fix as verified. Keep the inbound peer-body limit and this derived journal cap synchronized if either changes. A future protocol change that permits larger consensus proposal messages must revisit this bound before release.
